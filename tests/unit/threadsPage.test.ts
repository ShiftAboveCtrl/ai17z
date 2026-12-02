import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Page } from 'playwright';
import { PipelineError } from '@xbam/shared';
import type { ActionRequest, ChannelContext, VerificationResult } from '../../packages/channels/src/contract';
import { observeAuthPage } from '../../packages/channels/src/threads/auth';
import { attemptFrom, attemptNote, createdAtMs, timingOf, type Attempt } from '../../packages/channels/src/threads/attempt';
import {
  findOwnPost,
  lookForPriorAttempt,
  publishOnPage,
  readBackVerdict,
  type PublishInput,
} from '../../packages/channels/src/threads/composer';
import { readPosts } from '../../packages/channels/src/threads/page';
import { threadsAdapter } from '../../packages/channels/src/threads/index';
import { CODE_MINE, FakeThreads, LONG_AGO, ME } from '../support/fakeThreads';

/**
 * Threads, read and written through a page the test controls.
 *
 * Everything here runs the adapter's real code in a real Chromium page whose
 * every request is answered by `FakeThreads`, from the saved pages in
 * `tests/fixtures/threads`. Nothing reaches threads.com or anywhere else, and
 * `escaped` proves it.
 *
 * What this shows is that the adapter's logic is right against what its author
 * believes Threads looks like and does. It does not show what Threads looks
 * like. Live verification against a signed-in account has not been possible.
 */

let fake: FakeThreads;
let page: Page;

beforeAll(async () => {
  fake = await FakeThreads.start();
}, 120_000);

afterAll(async () => {
  await fake?.stop();
});

beforeEach(async () => {
  fake.escaped.length = 0;
  fake.submissions.length = 0;
  fake.posts.length = 0;
  fake.profileLoads = 0;
  fake.signedIn = true;
  fake.composerPresent = true;
  fake.submit = 'accepted';
  fake.profileBroken = false;
  fake.omitTimes = false;
  fake.createdOffsetMs = 0;
  fake.createdAtOverride = null;
  notes.length = 0;
  await page?.close();
  page = await fake.page();
});

const VERIFIED: VerificationResult = {
  verified: true,
  detail: 'Signed in.',
  targetRef: null,
  targetUrl: null,
  targetAuthorHandle: ME,
  evidence: { authenticated: true, actionType: 'POST' },
};

/** Short waits: the defaults are what a real page needs and a test must not sit through them. */
const QUICK: Pick<PublishInput, 'readBack' | 'waits'> = {
  readBack: { waitBeforeLookMs: () => 50, reloads: 3 },
  waits: { composerCloseMs: 2_000, afterSubmitMs: 50 },
};

const notes: { note: Record<string, unknown>; submissionsSoFar: number }[] = [];
const publish = (text: string, extra: Partial<PublishInput> = {}) =>
  publishOnPage(page, {
    text,
    me: [ME],
    verification: VERIFIED,
    recordAttempt: async (note) => {
      notes.push({ note, submissionsSoFar: fake.submissions.length });
    },
    ...QUICK,
    ...extra,
  });

const profile = async () => page.goto(`https://www.threads.com/@${ME}`, { waitUntil: 'domcontentloaded' });

describe('reading posts off a profile', () => {
  it('finds each post by its own link, in page order, with its author and code', async () => {
    await profile();
    const posts = await readPosts(page);
    expect(posts.map((post) => [post.authorHandle, post.code])).toEqual([
      [ME, CODE_MINE],
      ['other_person', 'Zx9YwVuTsRq'],
      [ME, 'D1xYzAbCdEf'],
    ]);
    expect(posts[0]!.url).toBe(`https://www.threads.com/@${ME}/post/${CODE_MINE}`);
    expect(posts[0]!.createdAt).toBe('2026-11-30T10:00:00.000Z');
  });

  it('gives each post its own text and not its neighbour\'s, whatever it is wrapped in', async () => {
    await profile();
    const [first, second, third] = await readPosts(page);
    expect(first!.text).toContain('kiln finally holds temperature');
    expect(first!.text).not.toContain('Somebody else wrote this');
    expect(second!.text).toContain('Somebody else wrote this');
    expect(third!.text).toContain('glaze test number four came out matte');
    expect(third!.text).not.toContain('kiln');
  });

  it('does not count the bio as a post', async () => {
    await profile();
    for (const post of await readPosts(page)) expect(post.text).not.toContain('quarterly report summary');
  });

  it('reads a feed with a single post, and stops climbing at the main region', async () => {
    await page.goto('https://www.threads.com/', { waitUntil: 'domcontentloaded' });
    const posts = await readPosts(page);
    expect(posts.map((post) => post.authorHandle)).toEqual(['other_person']);
    expect(posts[0]!.text).toContain('Somebody else wrote this');
    expect(posts[0]!.text).not.toContain('For you');
  });

  it('returns nothing, without throwing, from a page with no posts', async () => {
    await page.setContent('<main><p>Nothing here yet.</p></main>');
    expect(await readPosts(page)).toEqual([]);
  });
});

describe('finding a post that is ours', () => {
  const NO_RELOAD = { waitBeforeLookMs: () => 0, reloads: 0 };
  /** A profile read before the attempt that held none of the posts under test. */
  const NOTHING_BEFORE: Attempt = { baseline: new Set(), startedAt: Date.parse('2026-11-01T00:00:00.000Z') };

  it('matches on author and text, and says whether it carries the whole draft', async () => {
    await profile();
    const found = await findOwnPost(page, 'Notes from the bench: the kiln finally holds temperature.', [ME], NO_RELOAD, NOTHING_BEFORE);
    expect(found).toEqual({ code: CODE_MINE, url: `https://www.threads.com/@${ME}/post/${CODE_MINE}`, exact: true, timing: 'new' });
  });

  it('matches through punctuation, case and spacing, as a rendered mention would differ', async () => {
    await profile();
    const found = await findOwnPost(page, 'NOTES from the bench; the kiln   finally holds temperature!', [ME], NO_RELOAD, NOTHING_BEFORE);
    expect(found?.code).toBe(CODE_MINE);
  });

  it('reports a shortened post as found and not exact, so it is never sent again', async () => {
    await profile();
    // The sixty characters a match is made on are all there; the end of the draft is not.
    const found = await findOwnPost(
      page,
      'Second post, wrapped in different elements on purpose: glaze test number four came out matte. Then the second firing cracked it.',
      [ME],
      NO_RELOAD,
      NOTHING_BEFORE,
    );
    expect(found).toMatchObject({ code: 'D1xYzAbCdEf', exact: false });
  });

  it('does not take somebody else\'s post for ours, even with the same words', async () => {
    await profile();
    expect(await findOwnPost(page, 'Somebody else wrote this and it was reposted here.', [ME], NO_RELOAD, NOTHING_BEFORE)).toBeNull();
  });

  it('does not find words that only the bio has', async () => {
    await profile();
    expect(await findOwnPost(page, 'quarterly report summary in the bio that must never count as a post', [ME], NO_RELOAD, NOTHING_BEFORE)).toBeNull();
  });

  it('finds nothing in an empty draft rather than everything', async () => {
    await profile();
    expect(await findOwnPost(page, '  ...  ', [ME], NO_RELOAD, NOTHING_BEFORE)).toBeNull();
  });

  it('turns what it saw into the verdict recovery reads: proof only for the whole draft', () => {
    expect(readBackVerdict({ code: CODE_MINE, url: 'https://www.threads.com/@someone_test/post/C8aBcD3eFgH', exact: true, timing: 'new' })).toMatchObject({
      done: true,
      remoteActionId: CODE_MINE,
      conclusive: true,
    });
    const absent = readBackVerdict(null);
    expect(absent).toMatchObject({ done: false, remoteActionId: null, conclusive: false });
    // Part of the text is something sent, and not the post that was approved.
    expect(readBackVerdict({ code: CODE_MINE, url: null, exact: false, timing: 'new' })).toMatchObject({ done: false, conclusive: false });
    // The whole of it, made just before the attempt began, cannot be shown to be this attempt's.
    expect(readBackVerdict({ code: CODE_MINE, url: null, exact: true, timing: 'near' })).toMatchObject({ done: false, conclusive: false, remoteActionId: null });
  });
});

describe('reading the sign-in page for real', () => {
  it('sees a signed-in home page, and as whom', async () => {
    await page.goto('https://www.threads.com/', { waitUntil: 'domcontentloaded' });
    expect(await observeAuthPage(page)).toMatchObject({ state: 'SIGNED_IN', handle: ME });
  });

  it('sees a plain login page as a login page and not a challenge', async () => {
    fake.signedIn = false;
    await page.goto('https://www.threads.com/', { waitUntil: 'domcontentloaded' });
    expect((await observeAuthPage(page)).state).toBe('AWAITING_LOGIN');
  });

  it('sees a code screen that also has a form as a challenge, and changes nothing on it', async () => {
    const { readFileSync } = await import('node:fs');
    const html = readFileSync(new URL('../fixtures/threads/challenge-code.html', import.meta.url), 'utf8');
    await page.setContent(html);
    const before = await page.content();
    const seen = await observeAuthPage(page);
    expect(seen).toMatchObject({ state: 'CHALLENGE', challengeKind: 'two_factor' });
    expect(seen.detail).not.toMatch(/\d{4,}/);
    expect(await page.content()).toBe(before);
    expect(await page.locator('input[name="verificationCode"]').inputValue()).toBe('');
  });
});

describe('publishing one post', () => {
  it('types it, submits it, and confirms it by finding it on the profile', async () => {
    const result = await publish('A first note from the test bench, with an @mention and a link.');
    expect(fake.submissions).toEqual(['A first note from the test bench, with an @mention and a link.']);
    expect(result.status).toBe('EXECUTED');
    expect(result.remoteActionId).toMatch(/^Fake/);
    expect(result.remoteActionUrl).toBe(`https://www.threads.com/@${ME}/post/${result.remoteActionId}`);
    expect(result.verification.evidence).toMatchObject({ readBackConfirmed: true, composerClosed: true, draftExact: true });
    expect(fake.escaped).toEqual([]);
  }, 60_000);

  it('confirms a post whose composer stayed open, because the profile is what decides', async () => {
    // A composer that does not close is ambiguous: usually a refusal, and
    // occasionally a post that was accepted anyway. Looking before deciding is
    // the whole difference between posting once and posting twice.
    fake.submit = 'accepted_composer_open';
    const result = await publish('This one went out although the composer stayed on screen.');
    expect(result.verification.evidence).toMatchObject({ readBackConfirmed: true, composerClosed: false });
    expect(result.remoteActionId).toMatch(/^Fake/);
    expect(fake.submissions).toHaveLength(1);
  }, 60_000);

  it('holds a post whose composer stayed open and which never appeared, and does not send it again', async () => {
    fake.submit = 'refused_composer_open';
    const result = await publish('Threads would not take this one.');
    // Returned, not thrown: an error that propagates is retried as though the
    // post did not go out, and from Post onwards nothing can say that.
    expect(result.status).toBe('EXECUTED');
    expect(result.remoteActionId).toBeNull();
    expect(result.verification.evidence).toMatchObject({ readBackConfirmed: false, composerClosed: false });
    expect(result.verification.detail).toMatch(/composer stayed open/i);
    expect(fake.submissions).toHaveLength(1);
  }, 60_000);

  it('holds a post whose composer closed and which never appeared', async () => {
    fake.submit = 'vanished';
    const result = await publish('This one closed and then went nowhere.');
    expect(result.remoteActionId).toBeNull();
    expect(result.verification.evidence).toMatchObject({ readBackConfirmed: false, composerClosed: true });
    expect(result.verification.detail).toMatch(/not visible on the profile/i);
    expect(fake.submissions).toHaveLength(1);
  }, 60_000);

  it('looks again when the profile lags, rather than calling a live post lost', async () => {
    fake.submit = 'accepted_late';
    const loadsBefore = () => fake.profileLoads;
    let atSubmit = -1;
    const result = await publish('This one only shows up on the second look.', {
      recordAttempt: async () => {
        // Called after the profile was read for the baseline and before Post.
        atSubmit = loadsBefore();
      },
    });
    expect(result.verification.evidence).toMatchObject({ readBackConfirmed: true });
    // The first read-back does not draw it, so a reload and a second read happened.
    expect(fake.profileLoads - atSubmit).toBeGreaterThanOrEqual(2);
    expect(fake.submissions).toHaveLength(1);
  }, 60_000);

  it('does not call a lagging post lost or found when it is not allowed to look again', async () => {
    fake.submit = 'accepted_late';
    const result = await publish('This one is still drawing when the only look is taken.', { readBack: { waitBeforeLookMs: () => 0, reloads: 0 } });
    expect(result.remoteActionId).toBeNull();
    expect(result.verification.evidence).toMatchObject({ readBackConfirmed: false });
  }, 60_000);

  it('stops with a retryable error, having typed nothing, when no composer opens', async () => {
    fake.composerPresent = false;
    const error = await publish('Nobody will ever see this draft.').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PipelineError);
    expect(error).toMatchObject({ reason: 'composer_did_not_open', errorClass: 'RETRYABLE' });
    expect(fake.submissions).toEqual([]);
    // Said to the executor in so many words: nothing was submitted, so a retry needs no look at the account.
    expect((error as PipelineError).data).toMatchObject({ beforeSubmit: true });
  }, 60_000);

  it('marks a failure to store the attempt as ended before the submit, and a held post as not', async () => {
    const stored = await publish('The attempt cannot be written down.', {
      recordAttempt: async () => {
        throw new Error('the database went away');
      },
    }).catch((e: unknown) => e);
    expect(stored).toMatchObject({ reason: 'attempt_not_recorded' });
    expect((stored as PipelineError).data).toMatchObject({ beforeSubmit: true });
    expect(fake.submissions).toEqual([]);

    // From Post onwards nothing is thrown, so nothing can be marked as unsent.
    fake.submit = 'vanished';
    const held = await publish('This one is submitted and then not found.');
    expect(held.status).toBe('EXECUTED');
    expect(held.verification.evidence).toMatchObject({ readBackConfirmed: false });
  }, 60_000);
});

describe('what the Threads adapter refuses, in a sentence and before it opens a browser', () => {
  // None of these reaches a session: they are decided from the request alone,
  // so a context that would throw if it were used proves that none was.
  const ctx = new Proxy({}, {
    get() {
      throw new Error('the adapter touched the context before refusing');
    },
  }) as unknown as ChannelContext;

  const request = (over: Partial<ActionRequest>): ActionRequest => ({
    type: 'POST',
    targetRef: null,
    text: 'Hello from the bench.',
    idempotencyKey: 'k1',
    dryRun: false,
    ...over,
  });

  const refusal = async (over: Partial<ActionRequest>) =>
    threadsAdapter.executeAction(ctx, request(over)).then(
      () => null,
      (error: unknown) => error as PipelineError,
    );

  it.each(['REPLY', 'LIKE', 'REPOST', 'DIRECT_MESSAGE'] as const)('refuses %s as unsupported, permanently, with nothing sent', async (type) => {
    const error = await refusal({ type, targetRef: 'https://www.threads.com/@someone_test/post/C8aBcD3eFgH' });
    expect(error).toMatchObject({ reason: 'unsupported_action', errorClass: 'PERMANENT' });
    expect(error?.message).toMatch(/not supported/i);
    expect(error?.message).toMatch(/Nothing was sent/);
    expect(error?.message).not.toMatch(/\bX\b/);
  });

  it('refuses a post with a picture, and does not send the text without it', async () => {
    const error = await refusal({
      media: [{ kind: 'IMAGE', mime: 'image/png', bytes: 10, sha256: 'a'.repeat(64), path: 'C:/Users/someone/pic.png' }],
    });
    expect(error).toMatchObject({ reason: 'media_unsupported', errorClass: 'PERMANENT' });
    expect(error?.message).toMatch(/text was not sent without it/);
  });

  it('refuses a thread continuation', async () => {
    const error = await refusal({ threadContinuation: { previousPartStatusId: 'C8aBcD3eFgH' } });
    expect(error).toMatchObject({ reason: 'thread_unsupported', errorClass: 'PERMANENT' });
  });

  it('refuses an empty post', async () => {
    expect(await refusal({ text: '' })).toMatchObject({ reason: 'empty_post', errorClass: 'PERMANENT' });
  });

  it('refuses a post over 500 characters, and says the text was not cut', async () => {
    const error = await refusal({ text: 'a'.repeat(501) });
    expect(error).toMatchObject({ reason: 'post_too_long_for_network', errorClass: 'PERMANENT' });
    expect(error?.message).toMatch(/501 characters/);
    expect(error?.message).toMatch(/not shortened/);
  });

  it('counts characters and not bytes, so 500 emoji are not too long', async () => {
    // Reaches the session, which the proxy context refuses by throwing: that is
    // the proof that the length check let it through.
    const error = await refusal({ text: '\u{1F600}'.repeat(500) });
    expect(error).not.toMatchObject({ reason: 'post_too_long_for_network' });
    expect(error?.message).toMatch(/touched the context/);
  });

  it('says reading is not supported, and returns no events without a browser', async () => {
    expect(await threadsAdapter.ingestEvents(ctx, { limit: 10 })).toEqual([]);
    await expect(threadsAdapter.resolveContext(ctx, {} as never)).rejects.toMatchObject({ reason: 'reading_unsupported', errorClass: 'PERMANENT' });
    const polled = await threadsAdapter.pollRadarSource!(ctx, { kind: 'mention_search', target: null, limit: 10, cursor: null });
    expect(polled.candidates).toEqual([]);
    expect(polled.error).toMatch(/not supported/i);
  });

  it('will not verify, nor claim to have already done, anything but a post', async () => {
    const verified = await threadsAdapter.verifyAction(ctx, request({ type: 'REPLY', targetRef: 'x' }));
    expect(verified.verified).toBe(false);
    expect(verified.detail).toMatch(/not supported/i);
    const done = await threadsAdapter.wasAlreadyDone!(ctx, request({ type: 'REPLY', targetRef: 'x' }));
    expect(done).toMatchObject({ done: false, conclusive: false });
  });
});

/**
 * A post is this attempt's only if its own time says it is newer than the attempt.
 *
 * The first version of the read-back matched the first sixty characters of the
 * draft against any recent post. The second excluded posts seen before Post was
 * pressed, which treats absence from one read of the profile as proof of
 * newness, and a profile that draws late or shows only the newest posts omits
 * posts that exist. Newness now rests on the post's own `datetime`, against a
 * clock written down before anything is typed; the earlier posts are an extra
 * filter and never the proof.
 */
describe('telling the post this attempt made from an older one', () => {
  const OLD = 'Here is the weekly field report from the workshop and the latest results. The red glaze worked.';
  const NEW = 'Here is the weekly field report from the workshop and the latest results. The blue glaze failed.';
  const seedAt = (text: string, visibleFromLoad: number, createdAt: string | null) =>
    fake.posts.unshift({ code: 'OldPost001', text, visibleFromLoad, createdAt });
  const seedOld = (text = OLD, visibleFromLoad = 1) => seedAt(text, visibleFromLoad, LONG_AGO);
  const NO_WAIT = { waitBeforeLookMs: () => 0, reloads: 0 };
  /** An attempt that began a minute ago, which is what a recovery is handed. */
  const began = (...codes: string[]): Attempt => ({ baseline: new Set(codes), startedAt: Date.now() - 60_000 });
  const justNow = () => new Date().toISOString();

  describe('a fresh send', () => {
    it('writes down what the profile held and when the attempt began, before Post is pressed', async () => {
      seedOld();
      const before = Date.now();
      await publish(NEW);
      expect(notes).toHaveLength(1);
      expect(notes[0]!.submissionsSoFar).toBe(0);
      expect(notes[0]!.note).toMatchObject({ kind: 'threads.attempt_start', handle: ME });
      expect(notes[0]!.note.codes).toEqual(expect.arrayContaining(['OldPost001', CODE_MINE]));
      expect(notes[0]!.note.startedAt).toBeGreaterThanOrEqual(before);
    }, 60_000);

    it('does not confirm a refused post under an older post with the same opening', async () => {
      seedOld();
      fake.submit = 'refused_composer_open';
      const result = await publish(NEW);
      expect(fake.submissions).toEqual([NEW]);
      expect(result.remoteActionId).toBeNull();
      expect(result.verification.evidence).toMatchObject({ readBackConfirmed: false });
    }, 60_000);

    it('does not confirm a refused post under an older post with exactly the same words', async () => {
      seedOld(OLD);
      fake.submit = 'refused_composer_open';
      const result = await publish(OLD);
      expect(result.remoteActionId).toBeNull();
      expect(result.verification.evidence).toMatchObject({ readBackConfirmed: false });
    }, 60_000);

    it('does not confirm a refused post under an older identical post that the first read of the profile did not draw', async () => {
      // The profile is still drawing when it is read before the attempt, so the
      // baseline lacks a post that exists. Absence is not newness: the post's own
      // time says it is old.
      seedOld(NEW, 2);
      fake.submit = 'refused_composer_open';
      const result = await publish(NEW);
      expect(notes[0]!.note.codes).not.toContain('OldPost001');
      expect(fake.submissions).toEqual([NEW]);
      expect(result.remoteActionId).toBeNull();
      expect(result.verification.evidence).toMatchObject({ readBackConfirmed: false });
    }, 60_000);

    it('confirms the new post under its own address when it was accepted', async () => {
      seedOld();
      const result = await publish(NEW);
      expect(result.verification.evidence).toMatchObject({ readBackConfirmed: true, draftExact: true });
      expect(result.remoteActionId).toMatch(/^Fake/);
      expect(result.remoteActionId).not.toBe('OldPost001');
    }, 60_000);

    it('holds a matching post that shows no time at all', async () => {
      fake.omitTimes = true;
      const result = await publish(NEW);
      expect(fake.submissions).toEqual([NEW]);
      expect(result.remoteActionId).toBeNull();
      expect(result.verification.evidence).toMatchObject({ readBackConfirmed: false });
    }, 60_000);

    it('holds a matching post whose time is before the attempt began', async () => {
      fake.createdOffsetMs = -10 * 60_000;
      const result = await publish(NEW);
      expect(result.remoteActionId).toBeNull();
      expect(result.verification.evidence).toMatchObject({ readBackConfirmed: false });
    }, 60_000);

    it('holds, with its address, a matching post stamped a little before the start, and does not confirm it', async () => {
      // Thirty seconds early is either a clock that runs behind or a post made
      // just before. Nothing here can tell which, so it is held, never confirmed.
      fake.createdOffsetMs = -30_000;
      const result = await publish(NEW);
      expect(result.remoteActionId).toBeNull();
      expect(result.verification.evidence).toMatchObject({ readBackConfirmed: false, postTiming: 'near', draftExact: true });
      expect(String(result.verification.evidence.postCode)).toMatch(/^Fake/);
      expect(result.verification.detail).toMatch(/just before this attempt began/);
      expect(fake.submissions).toHaveLength(1);
    }, 60_000);

    it('does not confirm a refused post under an identical post the owner made a minute before and the first read did not draw', async () => {
      const startedAt = Date.now();
      seedAt(NEW, 2, new Date(startedAt - 60_000).toISOString());
      fake.submit = 'refused_composer_open';
      const result = await publish(NEW, { now: () => startedAt });
      expect(notes[0]!.note.codes).not.toContain('OldPost001');
      expect(fake.submissions).toEqual([NEW]);
      expect(result.remoteActionId).toBeNull();
      expect(result.verification.evidence).toMatchObject({ readBackConfirmed: false, postTiming: 'near', postCode: 'OldPost001' });
    }, 60_000);

    it('confirms a post created at exactly the moment the attempt began', async () => {
      const startedAt = Date.now();
      fake.createdAtOverride = new Date(startedAt).toISOString();
      const result = await publish(NEW, { now: () => startedAt });
      expect(result.verification.evidence).toMatchObject({ readBackConfirmed: true, draftExact: true });
      expect(result.remoteActionId).toMatch(/^Fake/);
    }, 60_000);

    it('holds a matching post whose time has no zone, whichever zone the worker is in', async () => {
      // The wall clock of right now in UTC with the zone left off: on a worker in
      // Chicago a parser that guesses the local zone would read it as six hours in
      // the future and confirm it.
      fake.createdAtOverride = new Date().toISOString().slice(0, 19);
      const result = await publish(NEW);
      expect(result.remoteActionId).toBeNull();
      expect(result.verification.evidence).toMatchObject({ readBackConfirmed: false });
    }, 60_000);

    it('holds a new post that carries only part of the draft, and says its address', async () => {
      fake.submit = 'accepted_truncated';
      const draft =
        'The first firing went well and the second one is booked for Thursday, after the glaze has had a full day to dry, and then we will see whether the matte finish holds on the larger pieces.';
      const result = await publish(draft);
      expect(result.remoteActionId).toBeNull();
      expect(result.verification.evidence).toMatchObject({ readBackConfirmed: false, draftExact: false });
      expect(String(result.verification.evidence.postCode)).toMatch(/^Fake/);
      expect(result.verification.detail).toMatch(/only part of this text/);
    }, 60_000);
  });

  describe('a recovery', () => {
    it('says unknown, not done, for an older post with the same opening and nothing new', async () => {
      seedOld();
      const verdict = await lookForPriorAttempt(page, { text: NEW, me: [ME], attempt: began('OldPost001', CODE_MINE, 'D1xYzAbCdEf'), readBack: NO_WAIT });
      expect(verdict).toMatchObject({ done: false, conclusive: false, remoteActionId: null });
    });

    it('says unknown, not done, for an older identical post that the baseline never saw', async () => {
      // The delayed-existing-post case, for recovery. The baseline lacks the old
      // post, and only its own time keeps it from being called the attempt's.
      seedOld(NEW);
      const verdict = await lookForPriorAttempt(page, { text: NEW, me: [ME], attempt: began(CODE_MINE, 'D1xYzAbCdEf'), readBack: NO_WAIT });
      expect(verdict).toMatchObject({ done: false, conclusive: false, remoteActionId: null });
    });

    it('says unknown, not done, for an identical post made a minute before the attempt that the baseline never saw', async () => {
      const startedAt = Date.now();
      seedAt(NEW, 1, new Date(startedAt - 60_000).toISOString());
      const verdict = await lookForPriorAttempt(page, { text: NEW, me: [ME], attempt: { baseline: new Set([CODE_MINE]), startedAt }, readBack: NO_WAIT });
      expect(verdict).toMatchObject({ done: false, conclusive: false, remoteActionId: null });
      expect(verdict.detail).toMatch(/just before this attempt began/);
    });

    it('says done for a post created at exactly the moment the attempt began', async () => {
      const startedAt = Date.now();
      fake.posts.unshift({ code: 'NewPost002', text: NEW, visibleFromLoad: 1, createdAt: new Date(startedAt).toISOString() });
      const verdict = await lookForPriorAttempt(page, { text: NEW, me: [ME], attempt: { baseline: new Set(), startedAt }, readBack: NO_WAIT });
      expect(verdict).toMatchObject({ done: true, conclusive: true, remoteActionId: 'NewPost002' });
    });

    it('says unknown for a matching post whose time has no zone', async () => {
      fake.posts.unshift({ code: 'NewPost002', text: NEW, visibleFromLoad: 1, createdAt: new Date().toISOString().slice(0, 19) });
      const verdict = await lookForPriorAttempt(page, { text: NEW, me: [ME], attempt: began(), readBack: NO_WAIT });
      expect(verdict).toMatchObject({ done: false, conclusive: false, remoteActionId: null });
    });

    it('says done, and conclusively, for a new post that carries the whole draft', async () => {
      seedOld();
      fake.posts.unshift({ code: 'NewPost002', text: NEW, visibleFromLoad: 1, createdAt: justNow() });
      const verdict = await lookForPriorAttempt(page, { text: NEW, me: [ME], attempt: began('OldPost001', CODE_MINE, 'D1xYzAbCdEf'), readBack: NO_WAIT });
      expect(verdict).toMatchObject({ done: true, conclusive: true, remoteActionId: 'NewPost002' });
    });

    it('says unknown for a matching post with no time, even when it is not in the baseline', async () => {
      fake.posts.unshift({ code: 'NewPost002', text: NEW, visibleFromLoad: 1, createdAt: null });
      const verdict = await lookForPriorAttempt(page, { text: NEW, me: [ME], attempt: began(), readBack: NO_WAIT });
      expect(verdict).toMatchObject({ done: false, conclusive: false, remoteActionId: null });
    });

    it('says unknown for a matching post timed before the attempt, even when it is not in the baseline', async () => {
      fake.posts.unshift({ code: 'NewPost002', text: NEW, visibleFromLoad: 1, createdAt: new Date(Date.now() - 3_600_000).toISOString() });
      const verdict = await lookForPriorAttempt(page, { text: NEW, me: [ME], attempt: began(), readBack: NO_WAIT });
      expect(verdict).toMatchObject({ done: false, conclusive: false, remoteActionId: null });
    });

    it('never calls a partial match proof, even when it is new', async () => {
      fake.posts.unshift({ code: 'NewPost002', text: NEW.slice(0, 80), visibleFromLoad: 1, createdAt: justNow() });
      const verdict = await lookForPriorAttempt(page, { text: NEW, me: [ME], attempt: began(), readBack: NO_WAIT });
      expect(verdict).toMatchObject({ done: false, conclusive: false });
      expect(verdict.detail).toMatch(/only part of this text/);
    });

    it('finds nothing when nothing is known about the attempt, which is the safe answer', async () => {
      fake.posts.unshift({ code: 'NewPost002', text: NEW, visibleFromLoad: 1, createdAt: justNow() });
      await page.goto(`https://www.threads.com/@${ME}`, { waitUntil: 'domcontentloaded' });
      expect(await findOwnPost(page, NEW, [ME], NO_WAIT, null)).toBeNull();
    });

    it('is answered by the adapter, without a browser, as unknown when the attempt left no usable note', async () => {
      const ctx = { account: { handle: ME, settings: {} } } as unknown as ChannelContext;
      const ask = (attemptNoteValue?: Record<string, unknown>) =>
        threadsAdapter.wasAlreadyDone!(ctx, {
          type: 'POST',
          targetRef: null,
          text: NEW,
          idempotencyKey: 'k',
          dryRun: false,
          ...(attemptNoteValue ? { attemptNote: attemptNoteValue } : {}),
        });
      const noNote = await ask();
      expect(noNote).toMatchObject({ done: false, conclusive: false });
      expect(noNote.detail).toMatch(/no record of when this attempt began/);
      expect(await ask(attemptNote('somebody_else', ['OldPost001'], Date.now()))).toMatchObject({ done: false, conclusive: false });
      // A note from before the start time was written down cannot prove anything.
      expect(await ask({ kind: 'threads.attempt_start', handle: ME, codes: [] })).toMatchObject({ done: false, conclusive: false });
    });

    it('reads a note back only if it is the right kind, for this account, and well formed', () => {
      const at = Date.parse('2026-12-02T09:00:00.000Z');
      expect(attemptFrom(attemptNote(ME, ['a1', 'b2'], at), ME)).toEqual({ baseline: new Set(['a1', 'b2']), startedAt: at });
      expect(attemptFrom(attemptNote('other', ['a1'], at), ME)).toBeNull();
      expect(attemptFrom({ kind: 'something.else', handle: ME, codes: [], startedAt: at }, ME)).toBeNull();
      expect(attemptFrom({ kind: 'threads.attempt_start', handle: ME, codes: [1], startedAt: at }, ME)).toBeNull();
      expect(attemptFrom({ kind: 'threads.attempt_start', handle: ME, startedAt: at }, ME)).toBeNull();
      expect(attemptFrom({ kind: 'threads.attempt_start', handle: ME, codes: [] }, ME)).toBeNull();
      expect(attemptFrom({ kind: 'threads.attempt_start', handle: ME, codes: [], startedAt: 'yesterday' }, ME)).toBeNull();
      expect(attemptFrom({ kind: 'threads.attempt_start', handle: ME, codes: [], startedAt: 0 }, ME)).toBeNull();
      expect(attemptFrom(null, ME)).toBeNull();
      // An empty profile is a baseline; a missing note is not.
      expect(attemptFrom(attemptNote(ME, [], at), ME)).toEqual({ baseline: new Set(), startedAt: at });
    });

    it('sorts a post by its own time against the start, with no allowance for the clocks', () => {
      const start = Date.parse('2026-12-02T09:00:00.000Z');
      expect(timingOf('2026-12-02T09:00:00.000Z', start)).toBe('new');
      expect(timingOf('2026-12-02T09:00:01.000Z', start)).toBe('new');
      // One millisecond early is not new.
      expect(timingOf('2026-12-02T08:59:59.999Z', start)).toBe('near');
      expect(timingOf('2026-12-02T08:59:00.000Z', start)).toBe('near');
      expect(timingOf('2026-12-02T08:58:00.000Z', start)).toBe('near');
      expect(timingOf('2026-12-02T08:57:59.999Z', start)).toBe('older');
      expect(timingOf('2026-11-01T09:00:00.000Z', start)).toBe('older');
    });

    it('treats a time it cannot rely on as no time', () => {
      const start = Date.parse('2026-12-02T09:00:00.000Z');
      for (const bad of [null, undefined, '', '   ', 'now', '2m', '2 hours ago', '2026-12-02', '2026-12-02T10:00:00', '2026-12-02T10:00', '2026-12-02T10:00:00.000', '2026-12-02T10:00:00+0600', '2026-13-45T10:00:00Z']) {
        expect(timingOf(bad as string | null | undefined, start), String(bad)).toBe('unknown');
      }
      expect(timingOf('2026-12-02T10:00:00Z', Number.NaN)).toBe('unknown');
    });

    it('reads an explicit zone, whatever it is, as the same instant', () => {
      const start = Date.parse('2026-12-02T09:00:00.000Z');
      // 09:30 UTC, written several ways.
      for (const same of ['2026-12-02T09:30:00Z', '2026-12-02T09:30:00.000Z', '2026-12-02T04:30:00-05:00', '2026-12-02T15:00:00+05:30', '2026-12-02T09:30Z']) {
        expect(createdAtMs(same), same).toBe(Date.parse('2026-12-02T09:30:00Z'));
        expect(timingOf(same, start), same).toBe('new');
      }
      // The same wall clock with no zone says nothing.
      expect(createdAtMs('2026-12-02T09:30:00')).toBeNull();
    });

    it('gives the same answers whatever time zone the process runs in', () => {
      const start = Date.parse('2026-12-02T15:00:00.000Z');
      const before = process.env.TZ;
      try {
        for (const zone of ['UTC', 'America/Chicago', 'Pacific/Auckland', 'Asia/Kolkata']) {
          process.env.TZ = zone;
          // Six hours before the start in UTC, written without its zone: a parser
          // that guesses the local zone reads it as the start itself in Chicago.
          expect(timingOf('2026-12-02T09:00:00', start), zone).toBe('unknown');
          expect(timingOf('2026-12-02T09:00:00Z', start), zone).toBe('older');
          expect(timingOf('2026-12-02T15:00:00Z', start), zone).toBe('new');
          expect(timingOf('2026-12-02T10:00:00-05:00', start), zone).toBe('new');
        }
      } finally {
        if (before === undefined) delete process.env.TZ;
        else process.env.TZ = before;
      }
    });
  });

  describe('when it cannot be told apart, nothing is sent', () => {
    it('refuses to post when the profile cannot be read first, and sends nothing', async () => {
      fake.profileBroken = true;
      const error = await publish(NEW).catch((e: unknown) => e);
      expect(error).toMatchObject({ reason: 'profile_unreadable', errorClass: 'RETRYABLE' });
      expect(fake.submissions).toEqual([]);
      expect(notes).toEqual([]);
    }, 60_000);

    it('refuses to post when the note cannot be stored, and sends nothing', async () => {
      const error = await publish(NEW, {
        recordAttempt: async () => {
          throw new Error('the database is not answering');
        },
      }).catch((e: unknown) => e);
      expect(error).toMatchObject({ reason: 'attempt_not_recorded', errorClass: 'RETRYABLE' });
      expect(fake.submissions).toEqual([]);
    }, 60_000);

    it('refuses to post for an account with no handle, and sends nothing', async () => {
      const error = await publish(NEW, { me: [] }).catch((e: unknown) => e);
      expect(error).toMatchObject({ reason: 'handle_unknown', errorClass: 'RETRYABLE' });
      expect(fake.submissions).toEqual([]);
    }, 60_000);
  });
});
