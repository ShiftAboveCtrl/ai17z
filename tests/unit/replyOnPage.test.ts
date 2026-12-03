import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { endedBeforeSubmit } from '../../packages/channels/src/browserKit/submitBoundary';
import { replyOnPage } from '../../packages/channels/src/x/composer';
import { SEL } from '../../packages/channels/src/x/selectors';
import { verifyAnchoredAction } from '../../packages/channels/src/x/targets';

/**
 * The real reply composer, against a page this file controls.
 *
 * `replyOnPage` carries two things a development update thread depends on and
 * nothing else tests: which self targets it accepts (part one of a thread
 * replies to part zero, which is this account's own post), and where an attempt
 * stops relative to its submit, which decides whether the executor may retry it
 * without asking the account. A test that supplies the mark itself, or replaces
 * the adapter, passes with the code under test deleted; these call the function.
 *
 * Only the browser lease and the two page readers are replaced. Typing, the
 * read-back of the draft, the button check, the click, the keyboard fallback and
 * the check that the composer closed are the shipped code, run against a fake
 * page. Nothing here touches a browser or X.
 */

const TARGET = '123456';
const ME = 'example';

interface Scene {
  /** What the editor holds. */
  text: string;
  submitted: boolean;
  clicks: number;
  keys: string[];
  typed: string[];
  /** What happens when Post is clicked. */
  click: 'works' | 'throws';
  /** Whether the editor empties and detaches once something submits. */
  closesOnSubmit: boolean;
  /** Whether typing drops the last characters of every piece. */
  dropsKeystrokes: boolean;
  detached: boolean;
}

let scene: Scene;
let page: ReturnType<typeof fakePage>;

function freshScene(): Scene {
  return { text: '', submitted: false, clicks: 0, keys: [], typed: [], click: 'works', closesOnSubmit: true, dropsKeystrokes: false, detached: false };
}

function submit() {
  scene.submitted = true;
  if (scene.closesOnSubmit) {
    scene.text = '';
    scene.detached = true;
  }
}

function fakePage() {
  const editor: Record<string, unknown> = {
    isContentEditable: true,
    contains: (node: unknown) => node === editor,
    first: () => editor,
    locator: (selector: string) => byRole(selector),
    async click() {
      /* the reply control */
    },
    async waitFor(options?: { state?: string }) {
      if (options?.state === 'detached' && !scene.detached) throw new Error('still attached');
    },
    async evaluate(fn: (el: unknown) => unknown) {
      return fn(editor);
    },
    async focus() {
      (globalThis as unknown as { document: { activeElement: unknown } }).document = { activeElement: editor };
    },
    async type(value: string) {
      scene.typed.push(value);
      scene.text += scene.dropsKeystrokes ? value.slice(0, -3) : value;
    },
    async innerText() {
      return scene.text;
    },
    async count() {
      return 0;
    },
    async isVisible() {
      return true;
    },
    async isEnabled() {
      return true;
    },
  };
  const button: Record<string, unknown> = {
    ...editor,
    first: () => button,
    locator: (selector: string) => byRole(selector),
    async click() {
      scene.clicks += 1;
      if (scene.click === 'throws') throw new Error('element is covered by another element');
      submit();
    },
  };
  const none: Record<string, unknown> = { ...editor, first: () => none, locator: (selector: string) => byRole(selector), async count() { return 0; }, async isVisible() { return false; } };
  const byRole = (selector: string) => {
    if (selector === SEL.anySubmit) return button;
    if (selector === SEL.tweetArticle) return none;
    if (selector === SEL.dialog) return none;
    return editor;
  };
  return {
    locator: (selector: string) => byRole(selector),
    keyboard: {
      async press(key: string) {
        scene.keys.push(key);
        if (key === 'Delete') scene.text = '';
        if (key === 'Control+Enter' || key === 'Meta+Enter') submit();
      },
    },
    async goto() {
      /* parked */
    },
    async reload() {
      /* nothing new drawn */
    },
    async waitForTimeout() {
      /* not waiting */
    },
    async evaluate() {
      throw new Error('no page behind this fake');
    },
  };
}

vi.mock('../../packages/channels/src/x/page', async (original) => {
  const real = await original<typeof import('../../packages/channels/src/x/page')>();
  return {
    ...real,
    withSession: async (_ctx: unknown, _role: unknown, fn: (session: unknown) => Promise<unknown>) => fn({ page }),
    // What the page shows: the post anchored by the test, and afterwards our own reply.
    readArticle: async () => ({ statusId: TARGET, authorHandle: ME, text: 'The previous part.', url: null }),
  };
});
vi.mock('../../packages/channels/src/x/engagement', () => ({
  // The page as it is when the reply runs, which is not necessarily the page verification saw.
  anchorTarget: async () => ({ statusId: anchoredStatusId, authorHandle: authorAtExecution, text: 'The previous part.' }),
}));

/** Who wrote the post when it was verified, and who has written it by the time the reply runs. */
let authorAtVerification = ME;
let authorAtExecution = ME;
/** The status id the freshly loaded article reports. `replyOnPage` must judge this one and not the id it was asked for. */
let anchoredStatusId = TARGET;

const ctx = { account: { handle: ME, settings: {} } } as never;

function request(overrides: Record<string, unknown> = {}) {
  return {
    type: 'REPLY' as const,
    targetRef: TARGET,
    text: 'The next section of the thread, replying to the one before it.',
    idempotencyKey: 'devupdate:example:part:1',
    dryRun: false,
    ...overrides,
  } as never;
}

function verified(req: never) {
  const result = verifyAnchoredAction({
    request: req,
    statusId: TARGET,
    selfHandles: [ME],
    snapshot: { statusId: TARGET, authorHandle: authorAtVerification, text: 'The previous part.' },
  });
  return { ...result, targetRef: TARGET, targetAuthorHandle: authorAtVerification } as never;
}

beforeEach(() => {
  scene = freshScene();
  page = fakePage();
  authorAtVerification = ME;
  authorAtExecution = ME;
  anchoredStatusId = TARGET;
});

afterEach(() => {
  delete (globalThis as unknown as { document?: unknown }).document;
});

const run = (req: never) => replyOnPage(ctx, req, verified(req));
const outcome = (req: never) => run(req).then((value) => ({ value, error: null as unknown }), (error: unknown) => ({ value: null, error }));

describe('replying to this account\'s own post', () => {
  const continuation = { threadContinuation: { previousPartStatusId: TARGET } };

  it('accepts the previous part of a thread, and sends the reply', async () => {
    const { value, error } = await outcome(request(continuation));
    expect(error).toBeNull();
    expect(value).toMatchObject({ status: 'EXECUTED' });
    expect(scene.clicks).toBe(1);
    expect(scene.typed.join('')).toBe('The next section of the thread, replying to the one before it.');
  }, 60_000);

  it('refuses this account\'s own post when it is not the previous part, and types nothing', async () => {
    const { error } = await outcome(request({ threadContinuation: { previousPartStatusId: '999999' } }));
    expect(error).toMatchObject({ reason: 'self_reply', errorClass: 'PERMANENT' });
    expect(scene.typed).toEqual([]);
    expect(scene.clicks).toBe(0);
    expect(scene.keys).toEqual([]);
  }, 60_000);

  it('refuses an ordinary reply to this account\'s own post, and types nothing', async () => {
    const { error } = await outcome(request());
    expect(error).toMatchObject({ reason: 'self_reply', errorClass: 'PERMANENT' });
    expect(scene.typed).toEqual([]);
    expect(scene.clicks).toBe(0);
  }, 60_000);

  it('still replies to somebody else\'s post, as before', async () => {
    authorAtVerification = 'reader';
    authorAtExecution = 'reader';
    const { error } = await outcome(request());
    expect(error).toBeNull();
    expect(scene.clicks).toBe(1);
  }, 60_000);

  it('judges the article it loaded, not the id it was asked for', async () => {
    // Verified against the previous part, but the freshly loaded article now
    // reports another status. Trusting the requested id would reply into whatever
    // the page is showing, so it is refused with nothing typed.
    anchoredStatusId = '777777';
    const { error } = await outcome(request(continuation));
    expect(error).toMatchObject({ reason: 'self_reply', errorClass: 'PERMANENT' });
    expect(scene.typed).toEqual([]);
    expect(scene.clicks).toBe(0);
  }, 60_000);

  it('refuses a mismatched article even when somebody else wrote it', async () => {
    authorAtVerification = 'reader';
    authorAtExecution = 'reader';
    anchoredStatusId = '777777';
    const { error } = await outcome(request());
    expect(error).toMatchObject({ reason: 'self_reply', errorClass: 'PERMANENT' });
    expect(scene.typed).toEqual([]);
    expect(scene.clicks).toBe(0);
  }, 60_000);

  it('refuses when the post is this account\'s own at execution, though it was somebody else\'s at verification', async () => {
    authorAtVerification = 'reader';
    authorAtExecution = ME;
    const { error } = await outcome(request());
    expect(error).toMatchObject({ reason: 'self_reply', errorClass: 'PERMANENT' });
    expect(scene.typed).toEqual([]);
    expect(scene.clicks).toBe(0);
  }, 60_000);
});

describe('where an attempt stopped relative to its submit', () => {
  const continuation = { threadContinuation: { previousPartStatusId: TARGET } };

  it('marks a typing failure as ended before the submit, and never presses Post', async () => {
    scene.dropsKeystrokes = true;
    const { error } = await outcome(request(continuation));
    expect(error).toMatchObject({ reason: 'composer_text_mismatch', errorClass: 'RETRYABLE' });
    expect(endedBeforeSubmit(error)).toBe(true);
    expect(scene.clicks).toBe(0);
    expect(scene.submitted).toBe(false);
  }, 60_000);

  it('marks a refusal before the composer as ended before the submit', async () => {
    const { error } = await outcome(request());
    expect(error).toMatchObject({ reason: 'self_reply' });
    expect(endedBeforeSubmit(error)).toBe(true);
  }, 60_000);

  it('does not mark a failure after the click submitted', async () => {
    // Post was clicked and went through, then the composer stayed open and the
    // reply could not be found: from the click on, nothing can say it did not go out.
    scene.closesOnSubmit = false;
    const { error } = await outcome(request(continuation));
    expect(scene.clicks).toBe(1);
    expect(scene.submitted).toBe(true);
    expect(error).toMatchObject({ reason: 'composer_did_not_close' });
    expect(endedBeforeSubmit(error)).toBe(false);
  }, 60_000);

  it('does not mark a failure after the keyboard fallback submitted', async () => {
    // The click reported failure and the composer still held the draft, so the
    // keyboard shortcut sent it. Then the composer stayed open and nothing was found.
    scene.click = 'throws';
    scene.closesOnSubmit = false;
    const { error } = await outcome(request(continuation));
    expect(scene.clicks).toBe(1);
    expect(scene.keys.some((key) => /\+Enter$/.test(key))).toBe(true);
    expect(scene.submitted).toBe(true);
    expect(error).toMatchObject({ reason: 'composer_did_not_close' });
    expect(endedBeforeSubmit(error)).toBe(false);
  }, 60_000);

  it('does not mark a keyboard submit that itself throws', async () => {
    scene.click = 'throws';
    scene.closesOnSubmit = false;
    const press = page.keyboard.press;
    page.keyboard.press = async (key: string) => {
      await press(key);
      if (/\+Enter$/.test(key)) throw new Error('the page went away after the key');
    };
    const { error } = await outcome(request(continuation));
    expect(scene.submitted).toBe(true);
    expect(error).toBeInstanceOf(Error);
    expect(endedBeforeSubmit(error)).toBe(false);
  }, 60_000);
});
