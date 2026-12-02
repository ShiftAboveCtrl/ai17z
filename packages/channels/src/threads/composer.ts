import { PipelineError, sleep } from '@xbam/shared';
import { THREADS_NETWORK_PROFILE } from '@xbam/shared/contracts';
import type { Locator, Page } from '@xbam/browser';
import type { ActionResult, VerificationResult } from '../contract';
import {
  fillComposer,
  fingerprint,
  returnToIdle as kitReturnToIdle,
  visibleDialogOf,
  waitForEnabled,
  type OpenComposer,
} from '../browserKit';
import { SEL, THREADS_URLS } from './selectors';
import { goto, readPosts, readText, settle } from './page';
import { looksLikeThreadsBroke, profileUrl } from './targets';

/**
 * Publishing one original text post on Threads and confirming it arrived.
 *
 * The same discipline as X's `postOwn`, because the failure is the same: a post
 * has no target to get wrong and all of its risk is going out twice or going
 * out mangled. So the composer is proved to hold the whole draft before
 * anything is submitted, and afterwards the post is looked for on the account's
 * own profile rather than assumed from a composer that closed.
 *
 * Nothing here decides what to say. It types what it is given, submits it, and
 * goes and looks for it.
 */

export type { OpenComposer };

/** The longest a post may be. Threads' own limit; policy may be stricter and never looser. */
export const THREADS_POST_MAX_CHARS = THREADS_NETWORK_PROFILE.text.postMaxChars;

/**
 * How long each wait of the read-back is. A seam, not a setting: the default is
 * what a real page needs and a test passes something short.
 */
export interface ReadBackPacing {
  /** Before the first look at the profile and after each reload, as a function of the attempt. */
  waitBeforeLookMs: (attempt: number) => number;
  /** How many times the profile is reloaded and looked at again before the post is called unseen. */
  reloads: number;
}

/**
 * Three reloads, starting at three seconds and adding two each time.
 *
 * A profile lags behind a post Threads has already accepted, and the difference
 * between "not there" and "not drawn yet" is the difference between posting once
 * and posting twice, so it is worth fifteen seconds to ask again properly. These
 * are X's numbers: nothing about Threads' lag has been measured.
 */
export const DEFAULT_READ_BACK: ReadBackPacing = {
  waitBeforeLookMs: (attempt) => 3_000 + attempt * 2_000,
  reloads: 3,
};

/**
 * The two waits between pressing Post and looking at the profile.
 *
 * A seam for the same reason `ReadBackPacing` is: the defaults are what a real
 * page needs, and a test that had to sit through them for every scenario would
 * not be run.
 */
export interface SubmitWaits {
  /** How long a composer is given to close, or be emptied, once Post is pressed. */
  composerCloseMs: number;
  /** A pause after that, so the post has been accepted before the profile is asked about it. */
  afterSubmitMs: number;
}

export const DEFAULT_SUBMIT_WAITS: SubmitWaits = { composerCloseMs: 8_000, afterSubmitMs: 2_750 };

/** A post of ours found on the profile. `exact` says whether it carries the whole draft. */
export interface OwnPost {
  code: string;
  url: string | null;
  exact: boolean;
}

/**
 * Looks for a post of ours on the page it is on, matching on author and text.
 *
 * Found is proof. Not found never is: a profile lags, and a page that did not
 * draw reads the same as a profile with nothing on it. `exact` is separate from
 * found because they have different consequences: not finding the post may mean
 * nothing was sent, while finding a shortened one means something was sent and
 * must never be sent again.
 */
export async function findOwnPost(
  page: Page,
  text: string,
  me: readonly string[],
  pacing: ReadBackPacing = DEFAULT_READ_BACK,
): Promise<OwnPost | null> {
  // Sixty characters of fingerprint, not forty of raw text: stripping the
  // punctuation costs length, and a short needle matches the wrong post.
  const needle = fingerprint(text).slice(0, 60);
  if (!needle) return null;
  const whole = fingerprint(text);

  const scan = async (): Promise<OwnPost | null> => {
    for (const post of await readPosts(page)) {
      if (!me.includes(post.authorHandle)) continue;
      const seen = fingerprint(post.text);
      if (!seen.includes(needle)) continue;
      return { code: post.code, url: post.url, exact: seen.includes(whole) };
    }
    return null;
  };

  const first = await scan();
  if (first) return first;

  for (let attempt = 0; attempt < pacing.reloads; attempt += 1) {
    await page.reload({ waitUntil: 'domcontentloaded', timeout: 30_000 }).catch(() => undefined);
    await sleep(pacing.waitBeforeLookMs(attempt));
    const found = await scan();
    if (found) return found;
  }
  return null;
}

/**
 * What a look at the profile for an earlier attempt can honestly say.
 *
 * Finding it is proof. Not finding it never is, so absence is reported without
 * `conclusive`, and anything that must never send twice reads it as unknown.
 */
export function readBackVerdict(found: OwnPost | null) {
  if (!found) {
    return {
      done: false,
      remoteActionId: null,
      remoteActionUrl: null,
      detail: 'Nothing matching this text was seen on the profile.',
      conclusive: false,
    };
  }
  return {
    done: true,
    remoteActionId: found.code,
    remoteActionUrl: found.url,
    detail: `This was already sent as post ${found.code}; the previous attempt succeeded before it was recorded.`,
    conclusive: true,
  };
}

/** The dialog a person can actually see. Threads renders more than one dialog node. */
async function visibleDialog(page: Page): Promise<Locator | null> {
  return visibleDialogOf(page, SEL.dialog);
}

/**
 * The visible dialog, once Threads has had a moment to open one.
 *
 * The question is about the surface the composer is settling onto, which is a
 * different question from whether a dialog is open this instant when the thing
 * being waited for arrives after the editor does. Bounded and short: a composer
 * with no dialog around it is a real answer.
 */
async function settledDialog(page: Page, timeoutMs: number): Promise<Locator | null> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const dialog = await visibleDialog(page);
    if (dialog) return dialog;
    if (Date.now() >= deadline) return null;
    await sleep(150);
  }
}

/**
 * Waits for a composer, opening one if the page has none.
 *
 * Threads may put the editor in a dialog opened from its Create control or
 * inline at the top of the feed. An editor already on the page is used. Failing
 * that the control that opens one is pressed: that is the one place anything
 * here is clicked, because there is no editor yet to focus. The editor itself
 * is focused and typed into, never clicked, so nothing floating over it can
 * swallow the pointer.
 */
export async function openComposer(page: Page, timeoutMs = 15_000): Promise<OpenComposer | null> {
  let editor = page.locator(SEL.composer).first();
  let opened = false;
  if (!(await editor.isVisible().catch(() => false))) {
    const entry = page.locator(SEL.composeEntry).first();
    const visible = await entry
      .waitFor({ state: 'visible', timeout: Math.min(timeoutMs, 8_000) })
      .then(() => true)
      .catch(() => false);
    if (!visible) return null;
    const clicked = await entry.click({ timeout: 5_000 }).then(() => true).catch(() => false);
    if (!clicked) return null;
    opened = true;
    editor = page.locator(SEL.composer).first();
  }

  const appeared = await editor
    .waitFor({ state: 'visible', timeout: timeoutMs })
    .then(() => true)
    .catch(() => false);
  if (!appeared) return null;

  // Settled rather than sampled once: an inline editor can be on screen for a
  // moment before the dialog that will take over from it, and typing into the
  // first leaves the start of the draft behind in it.
  const dialog = await settledDialog(page, opened ? 4_000 : 1_800);
  return {
    scope: dialog ?? page.locator('main').first(),
    editor: dialog ? dialog.locator(SEL.composer).first() : editor,
    inDialog: dialog !== null,
  };
}

/**
 * Whether the composer has accepted what was in it.
 *
 * A dialog composer detaches; an inline one is emptied in place. Either is
 * Threads saying it took the text. That is evidence of acceptance and never
 * proof that the post is live, which is what the profile is for.
 */
export async function composerLetGo(editor: Locator, timeoutMs = 2_500): Promise<boolean> {
  const gone = await editor
    .waitFor({ state: 'detached', timeout: timeoutMs })
    .then(() => true)
    .catch(() => false);
  if (gone) return true;
  return ((await editor.innerText().catch(() => 'x')) ?? '').trim().length === 0;
}

/**
 * Waits for Threads to enable the Post button, and says why when it does not.
 *
 * Enabled on a debounce after input, so asking once straight after typing races
 * a page that is about to agree. A draft over the limit is refused earlier and
 * never reaches here, so a button that stays disabled is retryable: nothing has
 * been sent.
 */
export async function requirePostButton(submit: Locator): Promise<void> {
  const enabled = await submit
    .isEnabled()
    .then((ok) => ok || waitForEnabled(submit, 10_000))
    .catch(() => false);
  if (enabled) return;
  throw PipelineError.retryable(
    'post_button_disabled',
    'Threads did not enable the Post button within ten seconds of the text being typed. Nothing was posted.',
  );
}

/**
 * Presses Post.
 *
 * Clicked and not sent by keyboard. X accepts a keyboard shortcut for this and
 * Threads' is not known, and a key that does nothing in a rich text editor
 * inserts a line break into a draft that was already proved correct. A click
 * that fails is reported to the caller as an ambiguous submit, because Playwright
 * reports failure for a click that landed and then failed its own re-check.
 */
export async function submitComposer(opened: OpenComposer): Promise<void> {
  const submit = opened.scope.locator(SEL.submit).first();
  await submit.waitFor({ state: 'visible', timeout: 8_000 });
  await submit.click({ timeout: 5_000 });
}

/** Puts the action tab back on the home page after acting, with its tag re-asserted. */
export async function returnToIdle(page: Page): Promise<void> {
  await kitReturnToIdle(page, { homeUrl: THREADS_URLS.home, dialogSelector: SEL.dialog, role: 'ACTION' });
}

export interface PublishInput {
  text: string;
  /** Who the account answers to, lowercase. The first is the one whose profile is read back. */
  me: readonly string[];
  verification: VerificationResult;
  readBack?: ReadBackPacing;
  waits?: SubmitWaits;
}

/**
 * Posting something the agent decided to say, from navigation to reading it back.
 *
 * Takes a page rather than a context so that the whole of it can be run against
 * a page a test controls. The lease on the action tab is the caller's.
 *
 * **Outcomes, and what each means to the executor:**
 *
 * - Confirmed: the post was found on the profile. `EXECUTED` with
 *   `readBackConfirmed: true` and its code.
 * - Unconfirmed: anything from the first attempt to submit onwards that could
 *   not end in a found post. `EXECUTED` with `readBackConfirmed: false`, which
 *   the executor holds for the owner and never sends again. It is returned and
 *   not thrown because an error that propagates is retried as though the post
 *   did not go out, and from the moment Post is pressed nothing can say that.
 * - Thrown: only before Post is pressed, where nothing was sent and trying
 *   again cannot post twice.
 *
 * **A composer that does not close is ambiguous.** It is usually a post
 * Threads refused and occasionally one it accepted anyway, and the opposite
 * handling is right for each. So a composer left open is not treated as a
 * refusal: the profile is read exactly as it is when the composer closed, and
 * a post found there is confirmed whatever the composer did.
 */
export async function publishOnPage(page: Page, input: PublishInput): Promise<ActionResult> {
  const { text, me, verification } = input;
  const waits = input.waits ?? DEFAULT_SUBMIT_WAITS;

  await goto(page, THREADS_URLS.home);
  const opened = await openComposer(page, 10_000);
  if (!opened) {
    throw PipelineError.retryable(
      'composer_did_not_open',
      'The Threads composer did not open, so nothing was typed. If this keeps happening the page may look different from what AI17Z expects.',
    );
  }

  // The draft is cleared away on any failure up to here, so the next post does
  // not find half of this one sitting in the editor.
  try {
    await fillComposer(page, opened.editor, text);
    await requirePostButton(opened.scope.locator(SEL.submit).first());
  } catch (error) {
    await returnToIdle(page);
    throw error;
  }

  const unconfirmed = (detail: string, extra: Record<string, unknown>): ActionResult => ({
    // EXECUTED only means "submitted, nothing thrown": the executor decides the
    // real outcome from readBackConfirmed: false and holds the post.
    status: 'EXECUTED' as const,
    remoteActionId: null,
    remoteActionUrl: null,
    verification: {
      ...verification,
      detail,
      evidence: { ...verification.evidence, readBackConfirmed: false, ...extra },
    },
  });

  let composerClosed = false;
  let submitError: string | null = null;
  try {
    await submitComposer(opened);
    composerClosed = await composerLetGo(opened.editor, waits.composerCloseMs);
    await settle(waits.afterSubmitMs, waits.afterSubmitMs * 1.75);
  } catch (error) {
    // Not a reason to stop: a click that landed and then failed its own check
    // looks exactly like one that never landed. The profile decides.
    submitError = error instanceof Error ? error.message : String(error);
    composerClosed = await composerLetGo(opened.editor, 1_000).catch(() => false);
  }

  const handle = me[0];
  if (!handle) {
    return unconfirmed('Post submitted. This account has no handle recorded, so it could not be confirmed.', {
      composerClosed,
      ...(submitError ? { submitError } : {}),
    });
  }

  let readBack: OwnPost | null = null;
  try {
    await goto(page, profileUrl(handle));
    const broke = looksLikeThreadsBroke(await readText(page));
    readBack = await findOwnPost(page, text, me, input.readBack);
    if (!readBack && broke) {
      await returnToIdle(page);
      return unconfirmed('Post submitted, but Threads showed an error where the profile should be, so it could not be confirmed.', {
        composerClosed,
        profileShowedError: true,
        ...(submitError ? { submitError } : {}),
      });
    }
    await returnToIdle(page);
  } catch (error) {
    return unconfirmed(`Post submitted, but the profile could not be read back: ${(error as Error).message}`, {
      composerClosed,
      readBackError: (error as Error).message,
      ...(submitError ? { submitError } : {}),
    });
  }

  if (!readBack) {
    // Reported as executed but unconfirmed rather than retried: retrying a post
    // that may already be live is how an account posts twice.
    const how = submitError
      ? 'Pressing Post reported an error and the post was not visible on the profile on read-back.'
      : composerClosed
        ? 'Post submitted and the composer closed, but it was not visible on the profile on read-back.'
        : 'Post submitted, but the composer stayed open and it was not visible on the profile on read-back.';
    return unconfirmed(how, { composerClosed, ...(submitError ? { submitError } : {}) });
  }

  return {
    status: 'EXECUTED' as const,
    remoteActionId: readBack.code,
    remoteActionUrl: readBack.url,
    verification: {
      ...verification,
      detail:
        `Post confirmed on the profile as ${readBack.code}.` +
        (readBack.exact ? '' : ' What was published does not carry the whole draft.'),
      evidence: {
        ...verification.evidence,
        readBackConfirmed: true,
        composerClosed,
        postCode: readBack.code,
        draftExact: readBack.exact,
        ...(submitError ? { submitError } : {}),
      },
    },
  };
}
