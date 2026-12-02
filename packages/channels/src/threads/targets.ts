import { THREADS_NETWORK_PROFILE } from '@xbam/shared/contracts';

/**
 * Names and addresses on Threads, as pure functions over strings.
 *
 * Nothing here opens a page. They exist apart from the page code so that what
 * counts as a post address, or as the same person, is decided in one place that
 * a test can reach without a browser.
 */

/** What Threads accepts as a username: Instagram's rules, since the accounts are the same. */
const HANDLE = /^[a-z0-9._]{1,30}$/;

/** A person's username as this codebase compares them: no @, lowercase, or null when it is not one. */
export function normalizeHandle(input: string | null | undefined): string | null {
  if (!input) return null;
  const handle = input.trim().replace(/^@+/, '').toLowerCase();
  return HANDLE.test(handle) ? handle : null;
}

export interface PostLink {
  handle: string;
  /** The code in the address, which is the only identity a post has on the web app. */
  code: string;
}

/**
 * Reads the author and the code out of a post's address.
 *
 * Posts are addressed as `/@author/post/<code>`, where the code is a short
 * mixed-case string and not a number. Accepts a relative address, as a page's
 * own links are, and an absolute one on either of Threads' two domains. An
 * address on any other host is refused: a post link pasted from elsewhere is
 * not evidence about this network.
 */
export function parsePostLink(href: string | null | undefined): PostLink | null {
  if (!href) return null;
  let url: URL;
  try {
    url = new URL(href, 'https://www.threads.com');
  } catch {
    return null;
  }
  if (!/(^|\.)threads\.(com|net)$/i.test(url.hostname)) return null;
  const match = url.pathname.match(/^\/@([A-Za-z0-9._]{1,30})\/post\/([A-Za-z0-9_-]{5,40})\/?$/);
  if (!match) return null;
  const handle = normalizeHandle(match[1]);
  return handle ? { handle, code: match[2]! } : null;
}

/** A post's public address, or null when the author is not known. */
export function postUrl(handle: string | null, code: string): string | null {
  return handle ? THREADS_NETWORK_PROFILE.urls.post(code, handle) : null;
}

/** A person's profile address. */
export function profileUrl(handle: string): string {
  return THREADS_NETWORK_PROFILE.urls.profile(handle);
}

/**
 * Whether text a page is showing is Threads saying it could not show something.
 *
 * Used before an empty read is believed. An error page and an empty profile
 * both contain no posts, and only one of them is evidence that the post is not
 * there. The wording is a best reading: a phrase it misses fails towards
 * believing the page, so callers treat an absent post as "not seen" and never
 * as "not sent" either way.
 */
export function looksLikeThreadsBroke(pageText: string): boolean {
  return /something went wrong|couldn.t load|try again later|page isn.t available|this page isn.t available/i.test(pageText);
}
