import type { NormalizedEvent, RadarPollResult, ResolvedContext } from '@xbam/shared/contracts';
import { PipelineError, errorMessage } from '@xbam/shared';
import { captureScreenshot, safeUrl } from '@xbam/browser';
import type {
  ActionRequest,
  ActionResult,
  AuthObservation,
  ChannelAdapter,
  ChannelContext,
  ConnectionResult,
  DiagnosticCapture,
  HealthResult,
  IngestOptions,
  RadarPollRequest,
  VerificationResult,
} from '../contract';
import { markBeforeSubmit, submitBoundary } from '../browserKit/submitBoundary';
import { observeAuthPage } from './auth';
import { THREADS_POST_MAX_CHARS, lookForPriorAttempt, publishOnPage } from './composer';
import { goto, isAuthenticated, selfHandles, withSession } from './page';
import { attemptFrom } from './attempt';
import { THREADS_URLS } from './selectors';

export { observeAuthPage } from './auth';
export { CHALLENGE_SIGNALS as THREADS_CHALLENGE_SIGNALS, SEL as THREADS_SEL } from './selectors';
export { publishOnPage, findOwnPost, readBackVerdict, openComposer, THREADS_POST_MAX_CHARS } from './composer';
export type { PublishInput, ReadBackPacing, OwnPost } from './composer';
export { readPosts } from './page';
export type { PostSnapshot } from './page';
export { normalizeHandle as normalizeThreadsHandle, parsePostLink as parseThreadsPostLink } from './targets';

/**
 * What this build of the Threads channel will not do, in words an owner can read.
 *
 * One sentence per refusal and always the same shape: what was asked, that it
 * is not supported, and that nothing was sent. An adapter that pretended, by
 * returning an empty read or a success it did not earn, would hand the rest of
 * the system a fact it did not have.
 */
const NOT_SUPPORTED: Record<string, string> = {
  REPLY: 'Replying on Threads is not supported yet.',
  LIKE: 'Liking a post on Threads is not supported yet.',
  REPOST: 'Reposting on Threads is not supported yet.',
  DIRECT_MESSAGE: 'Direct messages on Threads are not supported yet.',
};

function refusalFor(type: string): string {
  return `${NOT_SUPPORTED[type] ?? `${type} is not supported on Threads.`} Nothing was sent.`;
}

const READING_NOT_SUPPORTED =
  'Reading Threads is not supported yet: this channel can publish one original post and read it back from the profile, and nothing else.';

/**
 * Threads, driven through the signed-in Chrome window the way X is.
 *
 * Publishes one original text post and confirms it by finding it on the
 * account's own profile. Replies, mentions, notifications, search and direct
 * messages are not supported, and each says so rather than returning something
 * that looks like nothing happened. See `docs/architecture/THREADS.md`.
 */
export const threadsAdapter: ChannelAdapter = {
  id: 'threads',
  displayName: 'Threads',
  capabilities: ['POST'],
  requiresBrowser: true,
  // Text only. A post with a file is refused by the executor before anything is
  // sent, which is the right answer for a composer whose upload control has
  // not been looked at.
  supportsMedia: false,
  radarSourceKinds: [],

  async connect(ctx: ChannelContext): Promise<ConnectionResult> {
    return withSession(ctx, 'ACTION', async ({ page }) => {
      await goto(page, THREADS_URLS.home);
      if (!(await isAuthenticated(page))) {
        // Looked at, never touched: a challenge here is the owner's to answer.
        const seen = await observeAuthPage(page);
        if (seen.state === 'CHALLENGE') {
          return { status: 'CHALLENGE_REQUIRES_USER' as const, detail: `${seen.detail} AI17Z stopped and left the window as it is.` };
        }
        return {
          status: 'NEEDS_AUTH' as const,
          detail: 'Not signed in. Open the authentication browser and log in to Threads, then test the session again.',
        };
      }
      const seen = await observeAuthPage(page);
      return {
        status: 'CONNECTED' as const,
        detail: seen.handle ? `Signed in as @${seen.handle}` : 'Signed in.',
        handle: seen.handle ?? ctx.account.handle,
      };
    });
  },

  async disconnect(ctx: ChannelContext): Promise<void> {
    const { closeSession } = await import('@xbam/browser');
    await closeSession(ctx.account.id);
  },

  async healthCheck(ctx: ChannelContext): Promise<HealthResult> {
    try {
      return await withSession(ctx, 'ACTION', async ({ page }) => {
        await goto(page, THREADS_URLS.home);
        if (!(await isAuthenticated(page))) {
          return {
            status: 'degraded' as const,
            detail: 'Browser reachable but the Threads session is signed out.',
            authenticated: false,
          };
        }
        // Which account, not just whether: a session signed in as somebody else
        // is the account that would post under the wrong name.
        const handle = await observeAuthPage(page).then((seen) => seen.handle ?? null).catch(() => null);
        return {
          status: 'healthy' as const,
          detail: handle ? `Signed in as @${handle}.` : 'Session is signed in.',
          authenticated: true,
          handle,
        };
      });
    } catch (error) {
      return { status: 'offline', detail: errorMessage(error), authenticated: false };
    }
  },

  /** Reports what the open sign-in window shows, without touching it. */
  async observeAuth(ctx: ChannelContext): Promise<AuthObservation> {
    try {
      return await withSession(ctx, 'ACTION', async ({ page }) => observeAuthPage(page));
    } catch (error) {
      return { state: 'UNREACHABLE', detail: errorMessage(error) };
    }
  },

  /**
   * Nothing to poll yet. Returns no events and opens no browser, so the account
   * poller can claim a connected Threads account without loading a page, and
   * without the log line a refusal on every tick would write.
   */
  async ingestEvents(_ctx: ChannelContext, _options: IngestOptions): Promise<NormalizedEvent[]> {
    return [];
  },

  async pollRadarSource(_ctx: ChannelContext, request: RadarPollRequest): Promise<RadarPollResult> {
    return { candidates: [], cursor: null, error: `${READING_NOT_SUPPORTED} (${request.kind})` };
  },

  async resolveContext(_ctx: ChannelContext, _event: NormalizedEvent): Promise<ResolvedContext> {
    throw PipelineError.permanent('reading_unsupported', READING_NOT_SUPPORTED);
  },

  async verifyAction(ctx: ChannelContext, request: ActionRequest): Promise<VerificationResult> {
    const empty = { targetRef: null, targetUrl: null, targetAuthorHandle: null };
    if (request.type !== 'POST') {
      return { verified: false, detail: refusalFor(request.type), ...empty, evidence: { supported: false } };
    }
    // A post has no target to anchor to. What can go wrong is the session: signed
    // out, or signed in as somebody other than the account this agent speaks for.
    return withSession(ctx, 'ACTION', async ({ page }): Promise<VerificationResult> => {
      await goto(page, THREADS_URLS.home);
      if (!(await isAuthenticated(page))) {
        return {
          verified: false,
          detail: 'The Threads session is signed out, so nothing can be posted.',
          ...empty,
          evidence: { authenticated: false },
        };
      }
      const live = await observeAuthPage(page).then((seen) => seen.handle ?? null).catch(() => null);
      const me = selfHandles(ctx);
      if (live && me.length > 0 && !me.includes(live)) {
        return {
          verified: false,
          detail: `This browser is signed in to Threads as @${live}, but this account is @${me[0]}. Nothing was posted.`,
          ...empty,
          targetAuthorHandle: live,
          evidence: { authenticated: true, signedInAs: live },
        };
      }
      const handle = live ?? me[0] ?? null;
      return {
        verified: true,
        detail: handle ? `Signed in as @${handle}. A post has no target to verify.` : 'Signed in.',
        ...empty,
        targetAuthorHandle: handle,
        evidence: { authenticated: true, actionType: 'POST' },
      };
    });
  },

  /**
   * Looks on the profile for the thing this action would have done.
   *
   * The same read-back that confirms a fresh post, asked before one is sent
   * rather than after. A worker can die between Threads accepting a post and
   * the row being updated, and the only way to tell those apart is to go and
   * look. Absence is never conclusive: a profile lags.
   */
  async wasAlreadyDone(ctx: ChannelContext, request: ActionRequest) {
    if (request.type !== 'POST') {
      return { done: false, remoteActionId: null, remoteActionUrl: null, detail: refusalFor(request.type), conclusive: false };
    }
    const me = selfHandles(ctx);
    // What the profile held before the attempt. Without it nothing on the profile
    // can be told apart from an older post that opens the same way, so there is
    // nothing to look for: the answer is "unknown", held for the owner and never
    // a reason to send again. Not opening a browser to say so is deliberate.
    const attempt = me[0] ? attemptFrom(request.attemptNote, me[0]) : null;
    if (!me[0] || !attempt) {
      return {
        done: false,
        remoteActionId: null,
        remoteActionUrl: null,
        detail:
          'There is no record of when this attempt began, so a post on the profile cannot be shown to be newer than it. It was not sent again.',
        conclusive: false,
      };
    }
    return withSession(ctx, 'ACTION', async ({ page }) => lookForPriorAttempt(page, { text: request.text, me, attempt }));
  },

  async executeAction(ctx: ChannelContext, request: ActionRequest): Promise<ActionResult> {
    // Refused before a browser is opened, and permanently: nothing about trying
    // again makes a reply possible.
    if (request.type !== 'POST') {
      throw PipelineError.permanent('unsupported_action', refusalFor(request.type));
    }
    if ((request.media ?? []).length > 0) {
      throw PipelineError.permanent(
        'media_unsupported',
        'Posting a picture or a clip to Threads is not supported yet. Nothing was sent, and the text was not sent without it.',
      );
    }
    if (request.threadContinuation) {
      throw PipelineError.permanent(
        'thread_unsupported',
        'Continuing a thread on Threads is not supported yet, because replying is not. Nothing was sent.',
      );
    }
    const chars = [...request.text].length;
    if (chars === 0) {
      throw PipelineError.permanent('empty_post', 'There is no text to post. Nothing was sent.');
    }
    // Never answered by cutting the text. A longer post is a decision for whoever
    // set the length, and a post that ends mid-sentence is worse than none.
    if (chars > THREADS_POST_MAX_CHARS) {
      throw PipelineError.permanent(
        'post_too_long_for_network',
        `This post is ${chars} characters and Threads accepts ${THREADS_POST_MAX_CHARS}. Nothing was posted and the text was not shortened. Lower this agent's post length.`,
        { chars, limit: THREADS_POST_MAX_CHARS },
      );
    }

    // Verifying only looks: whatever it throws, nothing was submitted.
    const verification = await threadsAdapter.verifyAction(ctx, request).catch((error: unknown) => {
      throw markBeforeSubmit(error);
    });
    if (!verification.verified) {
      // Refusing is the correct outcome: a post sent from a signed out or
      // wrongly signed in session is worse than a post that never goes out.
      throw markBeforeSubmit(
        PipelineError.review('session_unverified', verification.detail, { signedInAs: verification.targetAuthorHandle }),
      );
    }
    if (request.dryRun) {
      return { status: 'DRY_RUN', remoteActionId: null, remoteActionUrl: null, verification };
    }
    const me = selfHandles(ctx);
    // Covers leasing the tab as well as the page work, so a browser that would
    // not open is as plainly "nothing was sent" as a composer that would not type.
    const boundary = submitBoundary();
    return boundary.guard(() =>
      withSession(ctx, 'ACTION', async ({ page }) =>
        publishOnPage(page, {
          text: request.text,
          me,
          verification,
          boundary,
          ...(request.recordAttempt ? { recordAttempt: request.recordAttempt } : {}),
        }),
      ),
    );
  },

  async captureDiagnostics(ctx: ChannelContext, reason: string): Promise<DiagnosticCapture | null> {
    try {
      return await withSession(ctx, 'ACTION', async ({ page }) => {
        const shot = await captureScreenshot(page, ctx.storageDir, reason);
        return {
          kind: 'threads_browser_failure',
          message: reason,
          url: safeUrl(page),
          screenshotRelPath: shot?.relPath ?? null,
          meta: { accountHandle: ctx.account.handle, bytes: shot?.bytes ?? 0 },
        };
      });
    } catch (error) {
      ctx.logger.warn('diagnostic capture failed', { message: errorMessage(error) });
      return null;
    }
  },
};
