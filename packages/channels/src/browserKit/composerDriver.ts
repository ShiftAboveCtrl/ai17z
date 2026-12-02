import { PipelineError, sleep } from '@xbam/shared';
import type { Locator, Page } from '@xbam/browser';
import type { MediaAttachment } from '../contract';
import { settle } from './tabSession';

/**
 * Typing into a composer and proving it landed, on any network.
 *
 * A composer is a contenteditable node that its page wires up a few hundred
 * milliseconds after it appears, that an overlay can steal focus from, and that
 * re-renders mid-type. None of that is specific to one site, so the discipline
 * lives here and each network's folder supplies only its selectors and its own
 * wording for what went wrong.
 *
 * Nothing here decides *what* to say. It types what it is given and says
 * whether the whole of it arrived.
 */

/** A composer found on a page: where it is, what to type into, and whether it floated. */
export interface OpenComposer {
  scope: ReturnType<Page['locator']>;
  editor: ReturnType<Page['locator']>;
  inDialog: boolean;
}

/**
 * Reduces text to the letters and digits in it, lowercased.
 *
 * What was submitted and what a page renders back are never byte-identical:
 * a typed @mention becomes a link element and `innerText` puts whitespace around
 * it; smart quotes, non-breaking spaces and zero-width characters do the same
 * more quietly. Failing to recognise one's own text is not cosmetic: it is the
 * check that tells "refused" apart from "accepted and left the composer up",
 * and retrying the second posts twice.
 */
export function fingerprint(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, '');
}

/**
 * Polls until a control becomes enabled, or gives up.
 *
 * Playwright has no built-in wait for "enabled", only for visible, attached,
 * stable and editable, and sites toggle `aria-disabled` on a submit button a
 * beat after the composer changes, so a single check is a coin toss.
 */
export async function waitForEnabled(locator: Locator, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await locator.isEnabled().catch(() => false)) return true;
    await sleep(250);
  }
  return false;
}

/**
 * How long to wait for an editor to become genuinely usable.
 *
 * The contenteditable node is mounted before the editor behind it is wired, so
 * "the locator resolved" and "a keystroke will land" are several hundred
 * milliseconds apart on a cold profile.
 */
const COMPOSER_READY_MS = 10_000;

/**
 * How many times a draft may be prepared before giving up.
 *
 * Bounded on purpose. The failure this replaces was an open/type/clear/retype
 * cycle a person could watch happening, and an unbounded version of it is worse
 * than a refusal: it hammers the editor and leaves drafts behind.
 */
const COMPOSER_ATTEMPTS = 2;

/**
 * Proves a keystroke would land in this editor, before any keystroke is sent.
 *
 * Two swallowed results used to hide this: `focus()` and `type()` both ended in
 * `.catch(() => undefined)`. If focus landed anywhere but the editor, which is
 * exactly what an @-mention typeahead exists to do, the leading keystrokes went
 * to the overlay and the draft arrived short; and if the editor re-rendered
 * mid-type, the throw was discarded and a partial draft was left sitting there.
 *
 * Nothing is typed until this returns.
 */
export async function readyForTyping(editor: Locator): Promise<void> {
  await editor.waitFor({ state: 'visible', timeout: COMPOSER_READY_MS }).catch(() => {
    throw PipelineError.retryable('composer_not_visible', 'The composer did not become visible.');
  });

  // Editable, not merely present. `isContentEditable` is false while the page
  // still has the node mounted as a placeholder.
  const editable = await editor.evaluate((el) => (el as HTMLElement).isContentEditable).catch(() => false);
  if (!editable) {
    throw PipelineError.retryable(
      'composer_not_editable',
      'The composer is on screen but is not accepting input yet.',
    );
  }

  await editor.focus();

  // Verified, never assumed. `document.activeElement` is the only thing that
  // knows where the next keystroke actually goes.
  const holdsFocus = await editor
    .evaluate((el) => el === document.activeElement || el.contains(document.activeElement))
    .catch(() => false);
  if (!holdsFocus) {
    throw PipelineError.retryable(
      'composer_not_focused',
      'Focus did not land in the composer, so nothing was typed into it.',
    );
  }
}

/** Empties the editor. Select-all inside it, never across the page. */
export async function clearComposer(page: Page, editor: Locator): Promise<void> {
  await editor.focus().catch(() => undefined);
  await page.keyboard.press('Control+A').catch(() => undefined);
  await page.keyboard.press('Delete').catch(() => undefined);
  await settle(300, 600);
}

/**
 * Keystroke delay, in milliseconds. Each key also costs a CDP round trip, so a
 * character really takes about 28 ms, not 12.
 */
const TYPING_DELAY_MS = 12;

/**
 * Characters per `type` call. Playwright's `locator.type` is one action with
 * one deadline (the page default, 30 s), however long the text is. At about
 * 28 ms a character that deadline lands near 1,070 characters: a 1,438
 * character post was cut off at 1,063 and again at 1,084 on 2026-11-12, while
 * a 1,750 character post had gone through the day before on a faster machine.
 * The throw was swallowed, the retry hit the same wall, and the post never
 * reached the network. A chunk is far from any deadline, so length stops mattering.
 */
const TYPING_CHUNK_CHARS = 100;

/** Deadline for one chunk: ten times what it normally takes. */
const TYPING_CHUNK_TIMEOUT_MS = 15_000;

/**
 * How long one attempt may spend putting the text in. Everything the post does
 * while it holds the action tab has to finish inside the tab's 180 s hold
 * (`TAB_HOLD_MS`): opening the composer, this, the button wait, the submit and
 * the read-back on the profile. Those are bounded separately and add up to
 * about a minute at their slowest, so this is the one number that must not grow.
 */
const TYPING_BUDGET_CAP_MS = 70_000;

export function typingBudgetMs(chars: number): number {
  return Math.min(TYPING_BUDGET_CAP_MS, 20_000 + chars * 45);
}

/**
 * The longest draft that is still typed key by key from start to finish.
 *
 * Typing costs about 29 ms a character on the live machine: the 2026-12-02 post
 * of 5,409 characters reached 2,405 in the 70 s budget, which is 34 characters
 * a second with the pauses. At that rate 1,500 characters take about 45 s, so a
 * machine up to half as slow again still finishes inside the 70 s budget, and a
 * draft this short is entered exactly as it was before this limit existed (a
 * 1,750 character post had gone through on a faster machine). Past it, typing
 * cannot be trusted to finish inside the hold whatever the budget is set to
 * (6,000 characters would take about three minutes), so the body is inserted
 * instead, see `fillComposer`.
 */
export const TYPED_DRAFT_MAX_CHARS = 1_500;

/**
 * How much of a long draft is still typed with real key events.
 *
 * The first characters go in as keystrokes so the editor has seen genuine input
 * before anything is inserted: X only enables its post button once its editor
 * has processed real input events, and this keeps that true for a long draft
 * exactly as it is for a short one. Two hundred characters cost about six
 * seconds at the live rate.
 */
const TYPED_LEAD_CHARS = 200;

/**
 * Characters per insert call. An insert is one input event for the whole piece
 * and the editor re-renders once for it; small enough that no single call is
 * anywhere near its deadline, large enough that 25,000 characters are 50 calls.
 */
const INSERT_CHUNK_CHARS = 500;

/** Deadline for one inserted piece. A call that hangs is abandoned, never awaited for ever. */
const INSERT_CHUNK_TIMEOUT_MS = 15_000;

/** Least budget left for which a long draft is cleared and entered a second time. */
const SECOND_PASS_MIN_MS = 30_000;

/**
 * Types text in chunks, each with its own deadline, inside one overall budget.
 * Returns false when the budget ran out before the text was all sent. A chunk
 * that throws (the page replaced the node mid-type) is not fatal here: the caller
 * reads the composer back and decides, which is the only check that counts.
 */
export async function typeIntoEditor(editor: Locator, text: string, budgetMs: number): Promise<boolean> {
  const deadline = Date.now() + budgetMs;
  // Chunk on code points, never UTF-16 units: an emoji split across two chunks
  // is typed as two lone surrogates, and the read-back fingerprint compares
  // only letters and digits, so it would not notice the mangled glyph.
  const points = Array.from(text);
  for (let at = 0; at < points.length; at += TYPING_CHUNK_CHARS) {
    if (Date.now() >= deadline) return false;
    const chunk = points.slice(at, at + TYPING_CHUNK_CHARS).join('');
    try {
      await editor.type(chunk, { delay: TYPING_DELAY_MS, timeout: TYPING_CHUNK_TIMEOUT_MS });
    } catch {
      // The draft is partial or mangled by definition; stop sending the rest
      // after it and let the read-back say so.
      return true;
    }
  }
  return true;
}

/**
 * Inserts text at the caret of the focused editor, piece by piece, inside one
 * budget. Returns false when the budget ran out before all of it was sent.
 *
 * A line break is a real Enter key press and never part of an inserted piece:
 * the editor makes a paragraph of a key press, and that is what typing does, so
 * a draft keeps the same shape whichever way it went in. Everything else goes
 * through `keyboard.insertText`, which sends the piece as one native text input
 * (CDP `Input.insertText`, the same event a paste or an IME commit raises)
 * rather than one key event per character. That is what makes the time
 * independent of the length: on a Draft.js editor with link, hashtag and mention
 * decorators, the stand-in used to measure this, 25,000 characters in 500
 * character pieces took 0.7 s against 15 ms a character typed.
 *
 * Pieces are cut on code points, never UTF-16 units, for the reason typing is.
 * A piece that throws or hangs ends the insertion, as a chunk that throws ends
 * typing: the draft is partial by definition and the read-back says so.
 */
export async function insertIntoEditor(page: Page, text: string, budgetMs: number): Promise<boolean> {
  const deadline = Date.now() + budgetMs;
  const lines = text.split(/\r\n|\n/);
  for (let line = 0; line < lines.length; line += 1) {
    if (line > 0) {
      if (Date.now() >= deadline) return false;
      try {
        await page.keyboard.press('Enter');
      } catch {
        // The page replaced the editor mid-insert; the read-back reports the partial draft.
        return true;
      }
    }
    const points = Array.from(lines[line] ?? '');
    for (let at = 0; at < points.length; at += INSERT_CHUNK_CHARS) {
      if (Date.now() >= deadline) return false;
      const piece = points.slice(at, at + INSERT_CHUNK_CHARS).join('');
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          page.keyboard.insertText(piece),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error('insert timed out')), INSERT_CHUNK_TIMEOUT_MS);
          }),
        ]);
      } catch {
        // Partial by definition: stop here and let the read-back decide.
        return true;
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
  }
  return true;
}

/**
 * Puts the text into the composer, and proves the whole of it went in.
 *
 * Readiness is proved before typing rather than recovered from afterwards, and
 * the check is on the *entire* draft rather than its first characters: a draft
 * correct at the start and cut off later is the shape of the bug that shipped.
 *
 * **How the text goes in depends on its length, and only its length.** Up to
 * `TYPED_DRAFT_MAX_CHARS` it is typed key by key, as it always was. Past that,
 * typing cannot finish inside the tab's hold, so the first `TYPED_LEAD_CHARS`
 * are typed and the rest is inserted (`insertIntoEditor`). The read-back below
 * is the same for both: the whole draft, compared by fingerprint, before
 * anything is submitted, and a mismatch never submits. If the editor does not
 * accept an inserted body, the draft is cleared once and inserted again, and a
 * second failure ends in `composer_text_mismatch` with nothing posted. Typing
 * is not a fallback for a long draft, because it could not finish.
 *
 * The comparison is on the fingerprint, not the raw string, because an editor
 * turns a typed @mention into a link node. It strips punctuation and case and
 * nothing else: a missing word, a missing URL, or a missing first character
 * all still fail.
 */
export async function fillComposer(
  page: Page,
  editor: Locator,
  text: string,
  options: { budgetMs?: number } = {},
): Promise<string> {
  const wanted = fingerprint(text);
  const chars = Array.from(text).length;
  const inserted = chars > TYPED_DRAFT_MAX_CHARS;
  const budgetMs = options.budgetMs ?? (inserted ? TYPING_BUDGET_CAP_MS : typingBudgetMs(text.length));
  const finishBy = Date.now() + budgetMs;
  let landed = '';
  let outOfTime = false;
  let passes = 0;

  for (let attempt = 0; attempt < COMPOSER_ATTEMPTS; attempt += 1) {
    // A second pass of a long draft only when the budget can still hold one,
    // so the draft is not cleared to be started over with no time to finish it.
    if (attempt > 0 && inserted && finishBy - Date.now() < SECOND_PASS_MIN_MS) break;
    if (attempt > 0) await clearComposer(page, editor);

    await readyForTyping(editor);
    passes += 1;

    if (inserted) {
      // One budget for both halves and both attempts: the hold on the tab is
      // what is being protected, and a second pass must not double it.
      const lead = Array.from(text).slice(0, TYPED_LEAD_CHARS).join('');
      const leadSent = await typeIntoEditor(editor, lead, Math.min(typingBudgetMs(TYPED_LEAD_CHARS), Math.max(0, finishBy - Date.now())));
      outOfTime = !leadSent || !(await insertIntoEditor(page, Array.from(text).slice(TYPED_LEAD_CHARS).join(''), Math.max(0, finishBy - Date.now())));
    } else {
      outOfTime = !(await typeIntoEditor(editor, text, budgetMs));
    }
    await settle(400, 900);

    landed = (await editor.innerText().catch(() => '')).trim();
    if (fingerprint(landed) === wanted) return landed;

    // Typing that ran out of time will run out of time again: clearing a
    // composer and starting over would only double the hold on the tab.
    if (outOfTime) break;
  }

  if (outOfTime) {
    throw PipelineError.retryable(
      'composer_typing_timeout',
      `The text stopped going in at ${landed.length} of ${text.length} characters after ${Math.round(budgetMs / 1000)} seconds. Nothing was posted.`,
      { wantedChars: text.length, landedChars: landed.length, budgetMs },
    );
  }

  // Deliberately not a submit. A composer holding the wrong text is the one
  // situation where doing nothing is the whole job.
  const times = passes === 1 ? 'once' : `${passes} times`;
  throw PipelineError.retryable(
    landed ? 'composer_text_mismatch' : 'composer_empty',
    landed
      ? `The composer holds ${landed.length} characters of a ${text.length} character draft, after entering it ${times}. Nothing was posted.`
      : `The composer was still empty after entering the text ${times}. Nothing was posted.`,
    { wantedChars: text.length, landedChars: landed.length },
  );
}

/** How long each kind of upload is given before it is called failed. */
export const MEDIA_UPLOAD_BUDGET_MS = { IMAGE: 60_000, GIF: 90_000, VIDEO: 300_000 } as const;

const UPLOAD_FAILED = /fail|couldn.?t|could not|unable|too large|not supported|try again|went wrong/i;

/** Where a network keeps the parts of its upload UI. */
export interface MediaSelectors {
  /** The composer's own file input, scoped to the composer by the caller. */
  fileInput: string;
  /** One attached item. Counting these is how a finished upload is known. */
  attachedItem: string;
  /** Present on an item that is still uploading. */
  uploadProgress: string;
  /** Submit, whichever composer it belongs to. */
  submit: string;
  /** Where the page reports a failed upload. */
  toast: string;
}

/**
 * Puts files in the composer and waits until the page has them.
 *
 * The files go into the composer's own file input with `setInputFiles`. The
 * visible "add photos" button is never clicked: it opens a native picker, which
 * nothing here can drive. Focus goes back to the editor afterwards, because
 * attaching moves it and the keyboard submit fallback needs it there.
 *
 * Done when every file has its tile, none is still showing progress, and the
 * submit button is enabled: sites disable it for the length of an upload, so an
 * enabled button is the page agreeing, not this code guessing. Bounded, because
 * a video that never finishes is a stuck tab and not a reason to wait forever.
 *
 * Everything that goes wrong here is *retryable*: this runs before the submit,
 * so nothing has been sent and trying again cannot post twice.
 *
 * `networkName` is only for the sentences an owner reads.
 */
export async function attachMediaFiles(
  page: Page,
  opened: OpenComposer,
  media: readonly MediaAttachment[],
  selectors: MediaSelectors,
  options: { timeoutMs?: number; pollMs?: number; networkName: string },
): Promise<void> {
  if (media.length === 0) return;
  const pollMs = options.pollMs ?? 500;
  const timeoutMs = options.timeoutMs ?? Math.max(...media.map((m) => MEDIA_UPLOAD_BUDGET_MS[m.kind]));
  const network = options.networkName;

  const input = opened.scope.locator(selectors.fileInput).first();
  if ((await input.count().catch(() => 0)) === 0) {
    throw PipelineError.retryable('media_input_missing', 'The composer has no file input, so the attachment could not be added. Nothing was posted.');
  }
  try {
    await input.setInputFiles(
      media.map((m) => m.path),
      { timeout: 15_000 },
    );
  } catch (error) {
    throw PipelineError.retryable(
      'media_upload_failed',
      `The attachment could not be given to the composer: ${(error as Error).message}. Nothing was posted.`,
    );
  }

  const items = opened.scope.locator(selectors.attachedItem);
  const progress = opened.scope.locator(selectors.uploadProgress);
  const submit = opened.scope.locator(selectors.submit).first();
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const toast = ((await page.locator(selectors.toast).first().innerText({ timeout: 500 }).catch(() => '')) ?? '').trim();
    if (toast && UPLOAD_FAILED.test(toast)) {
      throw PipelineError.retryable('media_upload_failed', `${network} rejected the attachment: ${toast.slice(0, 160)}. Nothing was posted.`);
    }
    const attached = await items.count().catch(() => 0);
    const busy = await progress.count().catch(() => 0);
    if (attached >= media.length && busy === 0 && (await submit.isEnabled().catch(() => false))) break;
    if (Date.now() >= deadline) {
      throw PipelineError.retryable(
        'media_upload_timeout',
        `${network} had ${attached} of ${media.length} attachment${media.length === 1 ? '' : 's'} ready after ${Math.round(timeoutMs / 1000)} seconds${busy > 0 ? ' and was still uploading' : ''}. Nothing was posted.`,
        { attached, expected: media.length, uploading: busy },
      );
    }
    await sleep(pollMs);
  }
  await opened.editor.focus();
}
