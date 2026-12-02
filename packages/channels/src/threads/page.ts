import type { Page } from '@xbam/browser';
import type { ChannelContext } from '../contract';
import { navigate, readBodyText, settle, withTabSession } from '../browserKit';
import { POST_LINK_PATTERN, SEL } from './selectors';
import { normalizeHandle, parsePostLink, postUrl } from './targets';

/**
 * Driving a Threads page, without knowing what it is being driven for.
 *
 * Leasing the action tab, waiting the way a person waits and going somewhere
 * are the browser kit's. What is here is what knows what a Threads page is.
 */

export type { Page };
export { settle };
export const withSession = withTabSession;
export const goto = navigate;
export const readText = readBodyText;

export async function isAuthenticated(page: Page): Promise<boolean> {
  try {
    await page.locator(SEL.loggedIn).first().waitFor({ state: 'visible', timeout: 8_000 });
    return true;
  } catch {
    return false;
  }
}

/** The handles an account answers to: the one it was linked under and any the owner listed. Lowercase. */
export function selfHandles(ctx: ChannelContext): string[] {
  const settings = ctx.account.settings as { selfHandles?: unknown };
  const configured = Array.isArray(settings.selfHandles) ? (settings.selfHandles as unknown[]) : [];
  return [ctx.account.handle, ...configured]
    .map((handle) => (typeof handle === 'string' ? normalizeHandle(handle) : null))
    .filter((handle): handle is string => Boolean(handle));
}

/** One post as a page shows it, before anyone decides whether it is the one being looked for. */
export interface PostSnapshot {
  code: string;
  authorHandle: string;
  url: string | null;
  /** Everything the post's cell says, with its own header and counters. Compared by fingerprint, never displayed. */
  text: string;
  createdAt: string | null;
}

/** How many posts of a profile to look through. A just-published post is at or near the top. */
const MAX_POSTS_READ = 20;

/** How long one read of the page may take before it is called a failed read. */
const READ_TIMEOUT_MS = 15_000;

/**
 * The function sent into the page to find posts, as source text.
 *
 * **A string on purpose, and plain JavaScript.** A function written inline here
 * is compiled by whatever runs this package, and the installed worker runs it
 * under tsx, which keeps function names and so wraps every named function in a
 * `__name(...)` helper. Playwright serialises the compiled function into the
 * page, the helper is not there, and the evaluation throws a ReferenceError that
 * the caller can only read as "no posts". Vitest compiles differently and never
 * shows it, which is how it shipped once. Text is not compiled, so what runs in
 * the page is exactly what is written here, and no helper is ever injected into
 * the real site to make a transform work.
 *
 * It starts from each post's own link and climbs to the largest ancestor that
 * still holds exactly one distinct post link. That is the post's cell, found
 * without a single class name or test id, so a restyle of Threads cannot
 * quietly turn this into a reader of the wrong thing. The climb stops at the
 * page's main region: on a profile with a single post the largest ancestor
 * would otherwise be the whole page, bio included, and a bio that happened to
 * contain the words being looked for would read as the post.
 */
const FIND_POSTS_IN_PAGE = `(args) => {
  const pattern = new RegExp(args.pattern);
  const links = Array.prototype.slice.call(document.querySelectorAll(args.postLink));
  const codes = (parent) => {
    const seen = {};
    let count = 0;
    const inside = parent.querySelectorAll(args.postLink);
    for (let i = 0; i < inside.length; i += 1) {
      const m = pattern.exec(inside[i].getAttribute('href') || '');
      if (m && !seen[m[2]]) { seen[m[2]] = true; count += 1; }
    }
    return count;
  };
  const found = [];
  const seenCodes = {};
  for (let i = 0; i < links.length; i += 1) {
    const link = links[i];
    const m = pattern.exec(link.getAttribute('href') || '');
    if (!m || seenCodes[m[2]]) continue;
    seenCodes[m[2]] = true;
    let cell = link;
    for (let depth = 0; depth < 14; depth += 1) {
      const parent = cell.parentElement;
      if (!parent || parent === document.body || parent.tagName === 'MAIN' || parent.getAttribute('role') === 'main') break;
      if (codes(parent) !== 1) break;
      cell = parent;
    }
    const time = cell.querySelector('time') || link.querySelector('time');
    found.push({
      href: link.getAttribute('href') || '',
      text: cell.innerText || '',
      createdAt: time ? time.getAttribute('datetime') : null,
    });
    if (found.length >= args.max) break;
  }
  return found;
}`;

/**
 * The posts on the page, in page order, or null when the page could not be read.
 *
 * Null and an empty list are different answers and the callers need both: an
 * empty list is a profile with nothing on it, which is evidence, and null is a
 * renderer that failed or would not answer, which is not. Conflating them is how
 * a failed read of the profile before a post would have read as "no earlier
 * posts" and let any later match look new.
 */
export async function tryReadPosts(page: Page, max = MAX_POSTS_READ): Promise<PostSnapshot[] | null> {
  // A string is an expression, and one that evaluates to a function is not
  // called, so the call is written into the text with its arguments as JSON.
  const call = `(${FIND_POSTS_IN_PAGE})(${JSON.stringify({ pattern: POST_LINK_PATTERN, postLink: SEL.postLink, max })})`;
  const evaluation = (page.evaluate(call) as Promise<
    { href: string; text: string; createdAt: string | null }[]
  >).catch(() => null);

  // A renderer that has stopped answering must not hold the action tab for ever.
  let timer: NodeJS.Timeout | undefined;
  const raw = await Promise.race([
    evaluation,
    new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), READ_TIMEOUT_MS);
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
  if (!raw) return null;

  const posts: PostSnapshot[] = [];
  for (const item of raw) {
    const link = parsePostLink(item.href);
    if (!link) continue;
    posts.push({
      code: link.code,
      authorHandle: link.handle,
      url: postUrl(link.handle, link.code),
      text: item.text,
      createdAt: item.createdAt,
    });
  }
  return posts;
}

/** The posts on the page, with a page that would not answer reading as an empty one. */
export async function readPosts(page: Page, max = MAX_POSTS_READ): Promise<PostSnapshot[]> {
  return (await tryReadPosts(page, max)) ?? [];
}
