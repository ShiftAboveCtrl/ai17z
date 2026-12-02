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
 * The posts on the page, in the order the page lists them.
 *
 * Starts from each post's own link and climbs to the largest ancestor that
 * still holds exactly one distinct post link. That is the post's cell, found
 * without a single class name or test id, so a restyle of Threads cannot
 * quietly turn this into a reader of the wrong thing. The climb stops at the
 * page's main region: on a profile with a single post the largest ancestor
 * would otherwise be the whole page, bio included, and a bio that happened to
 * contain the words being looked for would read as the post.
 *
 * Returns an empty list for a page with no posts and **also** for one that
 * would not answer, because the callers treat both the same way: not seen is
 * not the same as not sent, and neither is ever reported as proof.
 */
export async function readPosts(page: Page, max = MAX_POSTS_READ): Promise<PostSnapshot[]> {
  const evaluation = page
    .evaluate(
      (args) => {
        const pattern = new RegExp(args.pattern);
        const codeOf = (element: Element): string | null => pattern.exec(element.getAttribute('href') ?? '')?.[2] ?? null;
        const links = Array.from(document.querySelectorAll(args.postLink));
        const found: { href: string; text: string; createdAt: string | null }[] = [];
        const seen = new Set<string>();
        for (const link of links) {
          const code = codeOf(link);
          if (!code || seen.has(code)) continue;
          seen.add(code);
          let cell: Element = link;
          for (let depth = 0; depth < 14; depth += 1) {
            const parent = cell.parentElement;
            if (!parent || parent === document.body || parent.tagName === 'MAIN' || parent.getAttribute('role') === 'main') break;
            const codes = new Set(Array.from(parent.querySelectorAll(args.postLink)).map(codeOf).filter(Boolean));
            if (codes.size !== 1) break;
            cell = parent;
          }
          found.push({
            href: link.getAttribute('href') ?? '',
            text: (cell as HTMLElement).innerText ?? '',
            createdAt: (cell.querySelector('time') ?? link.querySelector('time'))?.getAttribute('datetime') ?? null,
          });
          if (found.length >= args.max) break;
        }
        return found;
      },
      { pattern: POST_LINK_PATTERN, postLink: SEL.postLink, max },
    )
    .catch(() => null);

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
  if (!raw) return [];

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
