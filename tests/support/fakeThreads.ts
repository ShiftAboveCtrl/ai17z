import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type BrowserContext, type Page, type Route } from 'playwright';

/**
 * A stand-in for the Threads web app, served to a real Chromium page.
 *
 * Every request the page makes is answered here, so nothing reaches threads.com
 * or any other host, and a request to anywhere else is refused and recorded
 * (`escaped`) so a test can say that nothing left the machine. It is a
 * simulator of the **adapter's belief** about how Threads behaves, built from
 * the saved pages in `tests/fixtures/threads`; it is not evidence about the
 * real site, and live verification against a signed-in account has not been
 * possible.
 *
 * What a submit does is the scenario, because the adapter's whole discipline is
 * about what it believes when the page and the profile disagree.
 */

export const ME = 'someone_test';
export const CODE_MINE = 'C8aBcD3eFgH';

const fixture = (name: string): string =>
  readFileSync(fileURLToPath(new URL(`../fixtures/threads/${name}`, import.meta.url)), 'utf8');

/** What pressing Post does. */
export type Submit =
  /** The post is accepted, shows on the profile, and the composer closes. */
  | 'accepted'
  /** Accepted and live, but the composer is left open: ambiguous from the page alone. */
  | 'accepted_composer_open'
  /** Not accepted, and the composer is left open: the ordinary refusal. */
  | 'refused_composer_open'
  /** The composer closes and the post never appears. */
  | 'vanished'
  /** Accepted, but the profile only draws it from its second load on: a lagging profile. */
  | 'accepted_late'
  /** Accepted and live, but the page keeps only the first 110 characters: a post that is not the draft. */
  | 'accepted_truncated';

export interface Posted {
  code: string;
  text: string;
  /** The profile load from which this post is drawn. */
  visibleFromLoad: number;
  /** What the post's own time element says, or null for a post drawn with no time at all. */
  createdAt: string | null;
}

/** When the posts a test says were already there were made: long before any attempt. */
export const LONG_AGO = '2026-11-01T09:00:00.000Z';

export class FakeThreads {
  readonly escaped: string[] = [];
  readonly submissions: string[] = [];
  readonly posts: Posted[] = [];
  profileLoads = 0;
  signedIn = true;
  /** When true the profile page is Threads' error page, with no posts on it. */
  profileBroken = false;
  /** When false the home page has no Create control at all. */
  composerPresent = true;
  submit: Submit = 'accepted';
  /** When true a post the simulator makes is drawn with no time element. */
  omitTimes = false;
  /** Added to the time a post made by the simulator says it was created, to make it look older or newer. */
  createdOffsetMs = 0;
  /** When set, the exact time a post made by the simulator says it was created, whatever the clock says. */
  createdAtOverride: string | null = null;
  private serial = 0;

  private constructor(readonly browser: Browser, readonly context: BrowserContext) {}

  static async start(): Promise<FakeThreads> {
    const browser = await chromium.launch({ headless: true });
    const context = await browser.newContext();
    const fake = new FakeThreads(browser, context);
    await context.route(/.*/, (route) => fake.answer(route));
    return fake;
  }

  async page(): Promise<Page> {
    return this.context.newPage();
  }

  async stop(): Promise<void> {
    await this.context.close();
    await this.browser.close();
  }

  private async answer(route: Route): Promise<void> {
    const request = route.request();
    const url = new URL(request.url());
    if (!/(^|\.)threads\.com$/.test(url.hostname)) {
      this.escaped.push(request.url());
      await route.abort();
      return;
    }
    const html = (body: string) => route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body });

    if (url.pathname === '/__submit' && request.method() === 'POST') {
      const text = request.postData() ?? '';
      this.submissions.push(text);
      const code = `Fake${(this.serial += 1).toString().padStart(7, '0')}`;
      const live = this.submit !== 'refused_composer_open' && this.submit !== 'vanished';
      if (live) {
        this.posts.unshift({
          code,
          text: this.submit === 'accepted_truncated' ? text.slice(0, 110) : text,
          // Relative to the loads so far: a profile that lags draws the post from
          // the second look after the submit, whatever was loaded before it.
          visibleFromLoad: this.submit === 'accepted_late' ? this.profileLoads + 2 : 1,
          createdAt: this.omitTimes ? null : (this.createdAtOverride ?? new Date(Date.now() + this.createdOffsetMs).toISOString()),
        });
      }
      const close = ['accepted', 'vanished', 'accepted_late', 'accepted_truncated'].includes(this.submit);
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ close }) });
      return;
    }
    if (url.pathname === '/@' + ME) {
      this.profileLoads += 1;
      if (this.profileBroken) {
        await html('<main><p>Something went wrong. Try again later.</p></main>');
        return;
      }
      const drawn = this.posts
        .filter((post) => this.profileLoads >= post.visibleFromLoad)
        .map(
          (post) =>
            `<div data-pressable-container="true"><div><a href="/@${ME}">${ME}</a>` +
            `<a href="/@${ME}/post/${post.code}">${post.createdAt ? `<time datetime="${post.createdAt}">` : '<span>'}now${post.createdAt ? '</time>' : '</span>'}</a></div>` +
            `<div><span dir="auto"><span>${escapeHtml(post.text)}</span></span></div></div>`,
        )
        .join('\n');
      await html(fixture('profile-with-posts.html').replace('<!--NEW_POSTS-->', drawn));
      return;
    }
    if (url.pathname === '/') {
      if (!this.signedIn) {
        await html(fixture('login.html'));
        return;
      }
      let page = fixture('home-signed-in.html');
      if (!this.composerPresent) page = page.replace('aria-label="Create"', 'aria-label="Menu"');
      await html(page);
      return;
    }
    await route.fulfill({ status: 404, contentType: 'text/plain', body: 'not found' });
  }
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
