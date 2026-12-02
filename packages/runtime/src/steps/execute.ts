import type { Capability } from '@xbam/shared/contracts';

import {
  PipelineError,
  contentSignature,
  truncate,
} from '@xbam/shared';
import {
  actions as actionsRepo,
  devUpdates as devUpdatesRepo,
  agents as agentsRepo,
  capabilities as capabilitiesRepo,
  conversations as conversationsRepo,
  jobs as jobsRepo,
  legacyLedger,
  observability,
  ops,
  radar as radarRepo,
  relationships as relationshipsRepo,
  stances as stancesRepo,
  voice as voiceRepo,
  withTransaction,
} from '@xbam/database';
import { applyWritePolicy } from '@xbam/memory';

import { endedBeforeSubmit, getChannelAdapter } from '@xbam/channels';

import { recordExchange, topicsOfExchange } from '../relationship';
import {
  detectClaims,
  learnStancesFromOwnPost,
} from '../stance';

import {
  observeEntities,
} from '../arcs';
import { capabilityIdempotencyKey } from '../capabilityActions';
import {
  harvestIdeas,
  markIdeaUsed,
} from '../content';

import {
  DEFAULT_FOLLOW_UP_MS,
  canFollowUp,
} from '../followUp';
import { remoteActionsAllowed } from '../killSwitch';
import { postConfirmed, postUnconfirmed } from '../notify';
import { POST_OUTCOME_AMBIGUOUS, POST_OUTCOME_NOT_SENT, postHasReadBack, priorPostWasAmbiguous, priorPostWasNotSent } from '../postReadBack';
import { describeMedia, mediaRefsOf, resolvePostMedia } from '../postMedia';
import { decidedPostMedia, preparePostMedia } from '../postMediaDecision';
import { recordPublished } from '../experimentRuns';
import type { JobBundle } from '../loadJob';

import { checkActionRate } from '../policyGate';
import { checkDevUpdateAtSend } from '../devUpdateGuard';
import { paperReplyForJob } from '../paperCapabilities';
import { signalIdeaRefusal } from '../signalRadar';
import { receiptIdeaRefusal } from '../radarReceipts';
import { checkPaperRecordAtSend } from '../studioPaperVoice';
import { paperRecordSendText } from '../studioRecordLink';
import { checkTraderDnaAtSend } from '../studioTraderDna';
import { checkMostCheckedAtSend } from '../studioCheckBoard';
import { checkNarrativePulseAtSend } from '../narrativePulse';
import { asksForPublicHome, HOME_IDEA_SOURCE, publicHomeReply, publicHomeSendRefusal } from '../studioPublicHome';
import { capacityClassForEvent, checkWriteCapacity } from '../capacity';

import { adapterContext } from '../channelContext';
import { checkEvidenceCardAtSend } from '../evidenceCard';
import { decidedEvidenceCardImage, prepareEvidenceCardImage } from '../evidenceCardImage';
import { checkReceiptsRecapAtSend } from '../receiptsRecap';
import { decidedReceiptsRecapImage, prepareReceiptsRecapImage } from '../receiptsRecapImage';

/**
 * Sending it, and recording what happened.
 *
 * The only step that touches a remote service, and the largest by some way,
 * because everything that can be got wrong once is guarded here: the
 * capability re-check that a queued job cannot outrun, duplicate suppression,
 * the kill switch, and the read-back that decides whether an action that
 * looked ambiguous actually went out.
 */

async function captureFailureDiagnostics(bundle: JobBundle, actionId: string | null, reason: string): Promise<void> {
  const adapter = getChannelAdapter(bundle.job.channel);
  try {
    const ctx = await adapterContext(bundle);
    const capture = await adapter.captureDiagnostics(ctx, reason);
    if (!capture) return;
    let artifactId: string | null = null;
    if (capture.screenshotRelPath) {
      const artifact = await ops.createArtifact({
        kind: 'SCREENSHOT',
        jobId: bundle.job.id,
        actionId,
        accountId: bundle.job.accountId,
        agentId: bundle.agent.id,
        mimeType: 'image/png',
        relPath: capture.screenshotRelPath,
        bytes: Number(capture.meta.bytes ?? 0),
      });
      artifactId = artifact.id;
    }
    const diagnostic = await ops.createDiagnostic({
      jobId: bundle.job.id,
      actionId,
      accountId: bundle.job.accountId,
      channel: bundle.job.channel,
      kind: capture.kind,
      url: capture.url,
      targetRef: bundle.job.resolvedContext?.targetRef ?? null,
      errorClass: 'RETRYABLE',
      message: capture.message,
      artifactId,
      meta: capture.meta,
    });
    await observability.emitTrace({
      jobId: bundle.job.id,
      agentId: bundle.agent.id,
      type: 'DIAGNOSTIC_CAPTURED',
      level: 'warn',
      message: capture.message,
      data: { diagnosticId: diagnostic.id, hasScreenshot: Boolean(artifactId) },
    });
  } catch (error) {
    // Diagnostics are best-effort; never let them replace the original failure.
    await observability.emitTrace({
      jobId: bundle.job.id,
      agentId: bundle.agent.id,
      type: 'DIAGNOSTIC_CAPTURED',
      level: 'warn',
      message: `Diagnostic capture failed: ${(error as Error).message}`,
      data: {},
    });
  }
}

/**
 * Records the turn, and remembers what was said in it.
 *
 * A rehearsal records the half that happened. Somebody really did send the
 * message, so it is worth remembering; the agent did not send a reply, so its
 * draft is not something it said.
 *
 * This was not enforced here and it caused a wrong answer in front of me. The
 * same job was rehearsed four times while a media bug was being fixed, and each
 * rehearsal wrote its draft into thread memory as "me: I can't see the image".
 * By the fourth run the vision model was working, the picture was described
 * correctly in the prompt, and the agent read its own three unsent drafts above
 * it and wrote "Still can't see the image". It was being consistent with
 * something it had never said.
 *
 * The rule already existed for relationships and stances -- learned from what
 * was published, never from a dry run -- and the transcript and thread memory
 * were the two places it was not applied.
 */
export async function persistTurnAndMemory(bundle: JobBundle, outgoing: string, remoteMessageId: string | null): Promise<void> {
  const published = !bundle.job.dryRun;

  if (bundle.job.conversationId && published) {
    await withTransaction(async (tx) => {
      await conversationsRepo.recordMessage(tx, {
        conversationId: bundle.job.conversationId!,
        direction: 'OUTBOUND',
        remoteMessageId,
        parentRemoteMessageId: bundle.event.remoteMessageId,
        authorHandle: bundle.account?.handle ?? bundle.persona.displayName,
        body: outgoing,
      });
    });
  }
  await applyWritePolicy(
    {
      agentId: bundle.agent.id,
      jobId: bundle.job.id,
      eventId: bundle.event.id,
      accountId: bundle.job.accountId,
      conversationId: bundle.job.conversationId,
      remoteHandle: bundle.job.resolvedContext?.targetAuthorHandle ?? bundle.event.remoteAuthorHandle,
      remoteUserId: bundle.event.remoteAuthorId,
      policy: bundle.policy.memory,
    },
    {
      incomingText: bundle.job.resolvedContext?.incomingText ?? bundle.event.text,
      // The draft of a reply that was never sent is not a thing the agent said.
      outgoingText: published ? outgoing : '',
    },
  );
}

/**
 * The approval gate and the action boundary.
 *
 * Everything before this point is reversible. This is the only place in XBAM
 * that touches the outside world, and it does so behind three guards: the
 * automation mode, the rate policy, and an idempotency claim.
 */
/**
 * The capability a text-less action is performed through.
 *
 * Only the two that `engage.ts` can also write. Everything else this path
 * executes has one writer, so there is nothing for its key to agree with.
 */
const CAPABILITY_FOR_ACTION: Record<string, string> = { LIKE: 'x.like', REPOST: 'x.repost' };
/** Bluesky has its own like. It has no repost here, so it has no entry for one. */
const BLUESKY_CAPABILITY_FOR_ACTION: Record<string, string> = { LIKE: 'bluesky.like' };

/**
 * The key this path claims an action under.
 *
 * Exported so the agreement with `performCapabilityAction` can be pinned by a
 * test rather than by two people remembering. A key that two writers spell
 * differently is not a key, and that has already cost one post two likes.
 */
export function actionIdempotencyKeyFor(input: {
  actionType: string;
  jobIdempotencyKey: string;
  targetRef: string | null;
  channel?: string;
}): string {
  const capabilityId = input.channel === 'farcaster'
    ? ({ LIKE: 'farcaster.like', REPOST: 'farcaster.recast' } as Record<string, string>)[input.actionType]
    : (input.channel === 'bluesky' ? BLUESKY_CAPABILITY_FOR_ACTION : CAPABILITY_FOR_ACTION)[input.actionType];
  if (!capabilityId || !input.targetRef) return input.jobIdempotencyKey;
  return capabilityIdempotencyKey({
    jobIdempotencyKey: input.jobIdempotencyKey,
    capabilityId,
    targetRef: input.targetRef,
  });
}

/** What an adapter stored about an attempt, when it stored an object. */
function noteOf(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

interface ThreadPart { updateId: string; index: number; previousPartStatusId: string | null }

export async function stepExecute(bundle: JobBundle): Promise<void> {
  const raw = (bundle.event.payload ?? {}) as { origin?: string; devUpdateId?: string };
  const update = raw.origin === 'dev_update' && raw.devUpdateId ? await devUpdatesRepo.getUpdate(raw.devUpdateId) : null;
  if (!update?.parts) return executePart(bundle);
  const parts = update.approvedParts ?? update.parts;
  const completed = bundle.job.dryRun ? [] : (await actionsRepo.listJobActions(bundle.job.id)).filter((a) => a.status === 'EXECUTED');
  if (!bundle.job.dryRun && parts.every((_, index) => completed.some((a) =>
    a.idempotencyKey === `devupdate:${update.id}:part:${index}` && a.remoteActionId))) {
    await jobsRepo.updateJob(bundle.job.id, { status: 'EXECUTED', touch: ['executedAt'], releaseLock: true });
    return;
  }
  const admitted = update.threadAdmittedAt !== null;
  // Preflight the whole unit before the first action claim or send.
  await checkDevUpdateAtSend({ raw, jobId: bundle.job.id, agentId: bundle.agent.id,
    accountId: bundle.job.accountId, dryRun: bundle.job.dryRun, text: bundle.job.validatedOutput ?? '',
    policy: bundle.policy, admittedThread: admitted,
    operatorText: [bundle.persona.biography, bundle.persona.customInstructions].filter(Boolean).join('\n') });
  if (!bundle.job.dryRun) {
    const granted = await capabilitiesRepo.grantsFor(bundle.agent.id, bundle.job.accountId!);
    if (!granted.has('POST') || !granted.has('REPLY')) throw PipelineError.permanent('capability_not_granted', 'Publishing a thread requires POST and REPLY permissions.');
    if (!getChannelAdapter(bundle.job.channel).capabilities.includes('REPLY')) throw PipelineError.permanent('thread_unsupported', 'This account cannot publish thread replies.');
  }
  if (!bundle.job.dryRun && await actionsRepo.threadTextAlreadySent(bundle.agent.id, bundle.job.accountId!, bundle.job.id, parts)) {
    throw PipelineError.permanent('dev_update_duplicate_part', 'A section of this thread was already published in another update. Nothing more was sent.');
  }
  if (!bundle.job.dryRun && !admitted) {
    const rate = await checkActionRate(bundle.agent.id, bundle.policy, bundle.job.accountId, capacityClassForEvent(bundle.event.type), parts.length);
    if (!rate.allow) throw PipelineError.retryable(rate.reason, rate.message, { retryAfterMs: rate.retryAfterMs });
    // The account lease protects admission. The stamp lives on the update, so a
    // later rewrite of resolved context cannot admit the thread a second time.
    if (!(await devUpdatesRepo.admitThread(update.id))) {
      throw PipelineError.review('dev_update_admission_lost', 'This thread was not admitted. Nothing more was sent.');
    }
  }
  let targetRef: string | null = null;
  for (let index = 0; index < parts.length; index += 1) {
    const part = { updateId: update.id, index, previousPartStatusId: targetRef };
    const key = `devupdate:${update.id}:part:${index}`;
    const resolvedContext = { ...bundle.job.resolvedContext!, targetRef };
    await executePart({ ...bundle, event: { ...bundle.event, payload: { ...raw, devUpdatePart: index,
      ...(index === 0 ? {} : { media: [] }) } }, job: { ...bundle.job,
      actionType: index === 0 || bundle.job.dryRun ? 'POST' : 'REPLY',
      idempotencyKey: key, validatedOutput: parts[index]!, resolvedContext } }, part);
    if (!bundle.job.dryRun) {
      const action = (await actionsRepo.listJobActions(bundle.job.id)).find((a) => a.idempotencyKey === key && a.status === 'EXECUTED');
      if (!action?.remoteActionId) throw PipelineError.review('dev_update_part_unconfirmed', 'A thread section has no confirmed published status id. The thread stopped.');
      targetRef = action.remoteActionId;
    }
  }
  await jobsRepo.updateJob(bundle.job.id, { status: bundle.job.dryRun ? 'DRY_RUN_COMPLETED' : 'EXECUTED',
    touch: ['executedAt'], releaseLock: true, lastError: null, errorClass: null });
}

/** The ordinary executor, also used for each thread section under the job's existing account lease. */
async function executePart(bundle: JobBundle, threadPart?: ThreadPart): Promise<void> {
  // Completed sections are durable and must not pass through send gates again.
  if (threadPart && !bundle.job.dryRun) {
    const done = (await actionsRepo.listJobActions(bundle.job.id)).find((a) => a.idempotencyKey === bundle.job.idempotencyKey && a.status === 'EXECUTED');
    if (done) return;
  }
  await preparePostMedia(bundle);
  const { job, policy } = bundle;
  const validated = job.validatedOutput;
  if (!validated) throw PipelineError.retryable('output_missing', 'Execution ran before validation produced output.');
  // A paper record post may be closed with the link the runtime proved; nothing
  // else changes the text here, and a link the model wrote is held.
  const output = await paperRecordSendText({ agentId: bundle.agent.id, raw: bundle.event.payload, text: validated, policy,
    operatorText: [bundle.persona.biography, bundle.persona.customInstructions].filter(Boolean).join('\n'),
    ownerApproved: Boolean(job.approvedAt),
  });
  await checkEvidenceCardAtSend(bundle, output);
  // After the send check, so the picture is drawn from the readings the approved text carries.
  await prepareEvidenceCardImage(bundle, output);
  // A recap is checked against the figures it was written from, then offered a picture of them.
  await prepareReceiptsRecapImage(bundle, await checkReceiptsRecapAtSend({ raw: bundle.event.payload, text: output, policy }));
  const paperReply = await paperReplyForJob(job.id);
  if (paperReply !== null && paperReply !== output) {
    throw PipelineError.review('paper_receipt_changed', 'The paper receipt changed after validation. Send the complete simulated record only.');
  }
  const signal = bundle.event.payload as { ideaSource?: string; ideaId?: string };
  if (job.actionType === 'REPLY' && asksForPublicHome(bundle.event.text ?? '')) {
    if (output !== await publicHomeReply(bundle.agent.id)) throw PipelineError.review('public_home_changed', 'The confirmed public home changed. Generate a fresh answer.');
  }
  if (signal.ideaSource === HOME_IDEA_SOURCE) {
    const refusal = await publicHomeSendRefusal(bundle.agent.id, output, true);
    if (refusal) throw PipelineError.permanent('public_home_refused', refusal);
  }
  if (signal.ideaSource === 'radar_receipt') {
    const retry = { afterMs: 0 };
    const refusal = signal.ideaId ? await receiptIdeaRefusal(signal.ideaId, output, { accountId: job.accountId, agentId: bundle.agent.id }, retry) : 'Receipt evidence is missing.';
    if (refusal && retry.afterMs > 0) throw PipelineError.retryable('receipt_limit', refusal, { retryAfterMs: retry.afterMs });
    if (refusal) throw PipelineError.permanent('receipt_publication_refused', refusal);
  }
  if (signal.ideaSource === 'market_signal') {
    const refusal = signal.ideaId ? await signalIdeaRefusal(signal.ideaId, output, { accountId: job.accountId, agentId: bundle.agent.id }) : 'Signal evidence is missing.';
    if (refusal) throw PipelineError.permanent('signal_publication_refused', refusal);
  }

  const context = job.resolvedContext;
  const targetRef = context?.targetRef ?? null;

  /*
    One key, whichever path got here first.

    `engage.ts` writes its action through `performCapabilityAction`, whose key
    is the job's plus the capability and the canonical target. This path used
    the job's key bare, so for a like the two spellings could never collide and
    the unique index on `actions.idempotency_key` had nothing to say about
    them. That is not hypothetical: it is how one post came to be liked twice
    on a live account four minutes apart, and `canonicalTarget` records those
    rows.

    The engagement record job is held out of the claim, so this path should not
    run for one at all. Should is not a guarantee, and the recovery reasoning
    says in as many words that a process dying inside the hold is safe because
    the action's idempotency key makes the second attempt a no-op. It only does
    if both writers spell it the same way. Now they do.

    A reply and a post are untouched: they have one writer, so there is nothing
    to agree with, and changing their keys would strand jobs queued under the
    old spelling across an upgrade.

    This is the claim only, which is the row the unique index covers. The copy
    handed to the adapter stays the job's, because the X adapter ignores it
    entirely and the mock is the only reader, deriving a fake remote id from it.
  */
  const actionIdempotencyKey = actionIdempotencyKeyFor({
    actionType: job.actionType,
    channel: job.channel,
    jobIdempotencyKey: job.idempotencyKey,
    targetRef,
  });

  // A development update is checked again on the text actually about to go
  // out, and against its project as it is now. Inside the account lease, so
  // its ceiling and spacing cannot be raced by another send on this account.
  await checkDevUpdateAtSend({
    raw: bundle.event.payload,
    jobId: job.id,
    agentId: bundle.agent.id,
    accountId: job.accountId,
    dryRun: job.dryRun,
    text: output,
    policy,
    operatorText: [bundle.persona.biography, bundle.persona.customInstructions].filter(Boolean).join('\n'),
    admittedThread: Boolean(threadPart && (await devUpdatesRepo.getUpdate(threadPart.updateId))?.threadAdmittedAt),
  });

  // A post made from the owner's Studio paper record is read once more as
  // finished text, with the policy as it is now: the owner may have switched
  // posting or PnL off since the idea was made, or edited the text in review.
  checkPaperRecordAtSend({ raw: bundle.event.payload, text: output, policy });
  // Likewise a post about a Trader DNA study, which may never name a wallet or
  // call one smart or worth copying, whatever the study or the model said.
  checkTraderDnaAtSend({ raw: bundle.event.payload, text: output, policy });
  // And the most checked digest: framed as checked, not endorsed, no advice, and nothing posted if Studio cannot be read.
  await checkMostCheckedAtSend({ raw: bundle.event.payload, text: output, policy });
  // The narrative pulse: not endorsed, no ranking by merit, nothing called rising without a before, no account named.
  await checkNarrativePulseAtSend({ raw: bundle.event.payload, text: output, policy });

  if (!job.dryRun) {
    // The final say on whether this action is permitted. Ingest checked the same
    // grant, but a permission revoked in between must stop the job here, and a
    // revoked permission is not something a retry can fix.
    if (job.accountId) {
      const granted = await capabilitiesRepo.grantsFor(bundle.agent.id, job.accountId);
      if (!granted.has(job.actionType as Capability)) {
        throw PipelineError.permanent(
          'capability_not_granted',
          `This agent is not permitted to ${job.actionType} through @${bundle.account?.handle ?? 'this account'}. Grant it on the account, then run the job again.`,
        );
      }
    }

    const rate = threadPart ? { allow: true as const } : await checkActionRate(
      bundle.agent.id,
      policy,
      bundle.job.accountId,
      capacityClassForEvent(bundle.event.type),
    );
    if (!rate.allow) {
      throw PipelineError.retryable(rate.reason, rate.message, { retryAfterMs: rate.retryAfterMs });
    }
    if (threadPart && job.accountId) {
      const capacity = await checkWriteCapacity(job.accountId, capacityClassForEvent(bundle.event.type));
      if (!capacity.allowed) throw PipelineError.retryable('account_capacity', capacity.message, { retryAfterMs: capacity.retryAfterMs ?? 60_000 });
    }
  }

  // A post has no target, so its signature is taken against the account itself.
  // Without this the "have we already sent this exact text" check simply does
  // not apply to posts, and an agent could publish the same thought twice.
  const signatureRef = targetRef ?? (job.actionType === 'POST' ? `self:post:${job.accountId ?? 'none'}` : null);
  const signature = threadPart && threadPart.index > 0 ? contentSignature(`devupdate:${threadPart.updateId}:part:${threadPart.index}`, output)
    : signatureRef ? contentSignature(signatureRef, output) : null;

  // A previous system may already have sent this exact text to this target.
  if (!job.dryRun && targetRef) {
    const legacy = legacyLedger.legacySignature(targetRef, output);
    if (await legacyLedger.legacyActionExists(bundle.agent.id, legacy)) {
      if (threadPart) throw PipelineError.permanent('dev_update_duplicate_part', 'A previous system already published this thread section. The thread stopped.');
      await jobsRepo.updateJob(job.id, { status: 'EXECUTED', touch: ['executedAt'], releaseLock: true });
      await observability.emitTrace({
        jobId: job.id,
        agentId: bundle.agent.id,
        type: 'ACTION_SKIPPED_DUPLICATE',
        level: 'warn',
        message: 'A previous system already sent this exact text to this target. Nothing was posted.',
        data: { legacySignature: legacy },
      });
      return;
    }
  }

  if (!threadPart && !job.dryRun && signature && (await actionsRepo.contentAlreadySent(bundle.agent.id, signature))) {
    await jobsRepo.updateJob(job.id, {
      status: 'EXECUTED',
      touch: ['executedAt'],
      releaseLock: true,
      lastError: null,
      errorClass: null,
    });
    await observability.emitTrace({
      jobId: job.id,
      agentId: bundle.agent.id,
      type: 'ACTION_SKIPPED_DUPLICATE',
      level: 'warn',
      message: 'This exact text was already sent to this target. Nothing was posted.',
      data: { signature },
    });
    return;
  }

  /*
    Files that go with a post, resolved and proved to be the ones that were
    approved before the action is claimed. A file that is gone or changed stops
    the job here, with nothing sent and nothing recorded as attempted, and an
    adapter that cannot carry files is refused rather than allowed to publish
    the text alone: a post meant to show something and saying it without is a
    different post.
  */
  const mediaRefs = job.actionType === 'POST'
    ? [...mediaRefsOf(bundle.event.payload), ...decidedPostMedia(bundle), ...decidedReceiptsRecapImage(bundle)]
    : job.actionType === 'REPLY' ? decidedEvidenceCardImage(bundle) : [];
  const sendingVia = getChannelAdapter(job.channel);
  if (mediaRefs.length > 0 && !sendingVia.supportsMedia) {
    throw PipelineError.permanent(
      'media_unsupported',
      `${sendingVia.displayName} cannot attach files to a post, so nothing was sent. Remove the attachment or post through a channel that supports it.`,
    );
  }
  const media = await resolvePostMedia(mediaRefs);

  const claim = await actionsRepo.claimAction({
    jobId: job.id,
    agentId: bundle.agent.id,
    accountId: job.accountId,
    channel: job.channel,
    type: job.actionType,
    dryRun: job.dryRun,
    idempotencyKey: actionIdempotencyKey,
    payload: { text: output, targetRef },
    targetRef,
  });

  if (claim.outcome === 'ALREADY_EXECUTED') {
    if (threadPart) return;
    await jobsRepo.updateJob(job.id, { status: 'EXECUTED', touch: ['executedAt'], releaseLock: true });
    if (job.actionType === 'POST') await postConfirmed(job.id).catch(() => undefined);
    await observability.emitTrace({
      jobId: job.id,
      agentId: bundle.agent.id,
      type: 'ACTION_SKIPPED_DUPLICATE',
      level: 'warn',
      message: `This event was already acted on remotely (${claim.action.remoteActionId ?? 'no id recorded'}).`,
      data: { actionId: claim.action.id, remoteActionId: claim.action.remoteActionId },
    });
    return;
  }
  if (claim.outcome === 'IN_PROGRESS') {
    throw PipelineError.retryable('action_in_progress', 'Another worker is already executing this action.');
  }

  const action = claim.action;
  const adapter = getChannelAdapter(job.channel);

  /*
    A development update that was attempted before is sent again only when the
    remote positively says it never arrived.

    The ordinary path retries a FAILED action blindly and treats a read-back
    that throws as "not done". For a reply that is a judgement call; for a post
    the owner reviewed, posting it twice in public is the worse error, and a
    send that timed out locally after X accepted it looks exactly like a
    failure. So for these, unknown means stop, with a reason a person can act on.
  */
  const devUpdate = (bundle.event.payload as { origin?: unknown } | null)?.origin === 'dev_update';
  /*
    The same rule for any post whose earlier attempt was submitted and could not
    be read back. It is not the rule for every post: one that failed before the
    composer opened is plainly safe to retry, and X can never prove absence from
    a lagging timeline, so applying this to all of them would stop every retry.
  */
  const priorAmbiguousPost = (job.actionType === 'POST' || media.length > 0) && priorPostWasAmbiguous(action.verification);
  /*
    A post a dead worker left EXECUTING is the same unknown: it may have died
    before the submit or after it, and X's timeline lags, so a scan that finds
    nothing proves nothing. Only a conclusive absence lets it be sent again.
    Replies and likes keep the looser rule below, where a miss is cheaper.
  */
  const staleInFlightPost = (job.actionType === 'POST' || media.length > 0) && claim.retakenFromStale;
  /*
    An earlier attempt that provably ended before the adapter tried to submit has
    nothing on the account to find: asking the remote would only turn "it never
    left the machine" into "unknown", which is how a 5,409 character update that
    never got past typing was failed for good on 2026-12-02. Only a row that was
    FAILED with that marker and is being retaken as FAILED qualifies. One left
    EXECUTING by a dead worker has no such proof (the marker may belong to the
    attempt before it), and an ambiguous marker always wins.
  */
  const priorNeverSent =
    priorPostWasNotSent(action.verification) && claim.retakenFromFailed === true && !claim.retakenFromStale && !priorAmbiguousPost;
  // The remote was already asked above, so the recovery check below does not ask twice.
  let remoteAsked = false;
  if ((devUpdate || priorAmbiguousPost || staleInFlightPost) && !priorNeverSent && !job.dryRun && (claim.retakenFromStale || claim.retakenFromFailed)) {
    remoteAsked = true;
    // What the earlier attempt actually sent, which is what might be on the
    // account. The job's text may have been edited since; looking for the new
    // wording would miss a post that went out under the old one.
    const attempted = action.payload as { text?: unknown; targetRef?: unknown; attemptNote?: unknown };
    const attemptedText = typeof attempted.text === 'string' ? attempted.text : output;
    const attemptedTarget = typeof attempted.targetRef === 'string' ? attempted.targetRef : targetRef;
    const already = adapter.wasAlreadyDone
      ? await adapter
          .wasAlreadyDone(await adapterContext(bundle), {
            type: job.actionType,
            targetRef: attemptedTarget,
            text: attemptedText,
            idempotencyKey: job.channel === 'farcaster' ? actionIdempotencyKey : job.idempotencyKey,
            dryRun: false,
            attemptNote: noteOf(attempted.attemptNote),
          })
          .catch(() => null)
      : null;
    /*
      For a post with files, matching text is not proof that this post went out:
      the text can be live without its picture. The remote has to say it saw the
      files too (`mediaConfirmed`), the same bar a fresh send is held to. Short
      of that it falls to the hold below, which never sends again.
    */
    if (already?.done && (media.length === 0 || already.mediaConfirmed === true)) {
      // The earlier attempt is what was published, and it stays the record.
      await actionsRepo.completeAction(action.id, {
        status: 'EXECUTED',
        remoteActionId: already.remoteActionId,
        remoteActionUrl: already.remoteActionUrl,
        contentSignature: threadPart ? signature : signatureRef ? contentSignature(signatureRef, attemptedText) : null,
        confirmsEarlierSend: true,
      });
      if (!threadPart) await jobsRepo.updateJob(job.id, { status: 'EXECUTED', touch: ['executedAt'], releaseLock: true });
      if (job.actionType === 'POST') await postConfirmed(job.id).catch(() => undefined);
      await observability.emitTrace({
        jobId: job.id,
        agentId: bundle.agent.id,
        type: 'ACTION_SKIPPED_DUPLICATE',
        level: 'warn',
        message: already.detail,
        data: { actionId: action.id, remoteActionId: already.remoteActionId, recovered: true },
      });
      return;
    }
    // Only a read-back that proves absence allows a second attempt. An empty
    // scan, a lagging timeline or a read that failed are all "unknown".
    if (!already || already.done !== false || already.conclusive !== true) {
      if (!devUpdate) {
        const message =
          'An earlier attempt to post this may or may not have reached the account, and that could not be confirmed. It was not sent again. Check the account before posting it yourself.';
        // Marked, so a later approval asks the remote again instead of sending, and
        // the owner is told: a row recovered from EXECUTING had no marker before.
        await actionsRepo.completeAction(action.id, {
          status: 'FAILED',
          errorClass: 'REVIEW_REQUIRED',
          lastError: message,
          verification: { ...(action.verification ?? {}), postOutcome: POST_OUTCOME_AMBIGUOUS },
        });
        await postUnconfirmed({
          jobId: job.id,
          agentId: bundle.agent.id,
          accountId: job.accountId,
          agentName: bundle.agent.name,
          handle: bundle.account?.handle ?? null,
          detail: 'An earlier attempt to post this was interrupted and the account could not be checked.',
        }).catch(() => undefined);
        throw PipelineError.review('post_unconfirmed', message);
      }
      const message =
        'An earlier attempt to post this development update may or may not have reached the account, and that could not be confirmed. It was not sent again. Check the account before resubmitting.';
      // Whatever marker an earlier attempt left describes that attempt, not this
      // one, and this one is unknown: it must not leave the row looking never-sent.
      const unknown = { ...(action.verification ?? {}) } as Record<string, unknown>;
      delete unknown.postOutcome;
      await actionsRepo.completeAction(action.id, { status: 'FAILED', errorClass: 'PERMANENT', lastError: message, verification: unknown });
      throw PipelineError.permanent('dev_update_send_unknown', message);
    }
    // Proven absent: the row now describes the attempt about to be made.
    if (attemptedText !== output || attemptedTarget !== targetRef) {
      await actionsRepo.setActionPayload(action.id, { text: output, targetRef });
    }
  }

  // An action recovered from a worker that died mid-flight. It may have died
  // before X saw the reply or after, and only X knows which — so ask, rather
  // than assume. Assuming it did not happen is how recovery becomes a
  // duplicate-post machine; assuming it did is how a reply silently vanishes.
  if (claim.retakenFromStale && !job.dryRun && !remoteAsked && adapter.wasAlreadyDone) {
    const already = await adapter
      .wasAlreadyDone(await adapterContext(bundle), {
        type: job.actionType,
        targetRef,
        text: output,
        idempotencyKey: job.channel === 'farcaster' ? actionIdempotencyKey : job.idempotencyKey,
        dryRun: false,
        attemptNote: noteOf((action.payload as { attemptNote?: unknown }).attemptNote),
      })
      .catch(() => null);

    if (already?.done) {
      await actionsRepo.completeAction(action.id, {
        status: 'EXECUTED',
        remoteActionId: already.remoteActionId,
        remoteActionUrl: already.remoteActionUrl,
        contentSignature: signature,
        confirmsEarlierSend: true,
      });
      await jobsRepo.updateJob(job.id, { status: 'EXECUTED', touch: ['executedAt'], releaseLock: true });
      await observability.emitTrace({
        jobId: job.id,
        agentId: bundle.agent.id,
        type: 'ACTION_SKIPPED_DUPLICATE',
        level: 'warn',
        message: already.detail,
        data: { actionId: action.id, remoteActionId: already.remoteActionId, recovered: true },
      });
      return;
    }
  }
  await observability.emitTrace({
    jobId: job.id,
    agentId: bundle.agent.id,
    type: 'ACTION_STARTED',
    message: job.dryRun ? `Dry run: ${job.actionType}` : `Executing ${job.actionType}`,
    data: {
      actionId: action.id,
      targetRef,
      dryRun: job.dryRun,
      // What goes with it, never where it is held.
      ...(media.length > 0 ? { media: describeMedia(media) } : {}),
    },
  });
  const ctx = await adapterContext(bundle);

  // The global pause, checked here and not earlier.
  //
  // This is the last moment before anything leaves the machine, and the race
  // the switch exists for is precisely a job that was already validated when
  // somebody pressed stop. A check at the top of the pipeline would leave a
  // window of exactly the length of the pipeline, which is the window that
  // matters. A dry run is exempt because it reaches nobody.
  if (!job.dryRun) {
    const gate = await remoteActionsAllowed();
    if (!gate.allowed) {
      await observability
        .emitTrace({
          jobId: job.id,
          agentId: bundle.agent.id,
          type: 'ACTION_BLOCKED',
          level: 'warn',
          message: gate.reason,
          data: { actionId: action.id, reason: 'paused_globally' },
        })
        .catch(() => undefined);
      // Retryable, not permanent: releasing the pause should let this go out,
      // and a job stopped by a person is not a job that failed.
      throw PipelineError.retryable('paused_globally', gate.reason, { retryAfterMs: 60_000 });
    }
  }

  try {
    const result = await adapter.executeAction(ctx, {
      type: job.actionType,
      targetRef,
      text: output,
      idempotencyKey: job.channel === 'farcaster' ? actionIdempotencyKey : job.idempotencyKey,
      dryRun: job.dryRun,
      // Kept with the attempt, in the row that recovery reads. Written under the
      // text and target this attempt is for, because a recovery that proved the
      // earlier send absent has just replaced the payload with exactly those.
      recordAttempt: async (note) => {
        await actionsRepo.setActionPayload(action.id, { text: output, targetRef, attemptNote: note });
      },
      ...(media.length > 0 ? { media } : {}),
      ...(threadPart?.previousPartStatusId && !job.dryRun && targetRef === threadPart.previousPartStatusId
        ? { threadContinuation: { previousPartStatusId: threadPart.previousPartStatusId } } : {}),
    });

    await observability.emitTrace({
      jobId: job.id,
      agentId: bundle.agent.id,
      type: 'TARGET_VERIFIED',
      message: result.verification.detail,
      data: result.verification.evidence,
    });

    /*
      A post is EXECUTED only with evidence it is public.

      The adapter submitted it, and what came back carries no id or address that
      was read off the account. That is not a failure and not a success: the post
      may be live. So the action is recorded as an unconfirmed attempt, the job
      goes to its owner (a review is never retried by the pipeline), and a later
      attempt asks the remote before sending anything (`priorAmbiguousPost`).
      Marking it EXECUTED would also have stamped a content signature and spent
      the idea for a post nobody has seen; leaving it retryable posts it twice.
    */
    // A reply sent with a picture is held to the same bar: public without its picture, or unread, is not "done".
    if ((threadPart || job.actionType === 'POST' || media.length > 0) && result.status !== 'DRY_RUN' && !postHasReadBack(result, { media: media.length })) {
      const message = `${result.verification.detail} It was not marked as posted and will not be sent again automatically.`;
      await actionsRepo.completeAction(action.id, {
        status: 'FAILED',
        errorClass: 'REVIEW_REQUIRED',
        lastError: message,
        verification: { ...(result.verification as unknown as Record<string, unknown>), postOutcome: POST_OUTCOME_AMBIGUOUS },
      });
      await postUnconfirmed({
        jobId: job.id,
        agentId: bundle.agent.id,
        accountId: job.accountId,
        agentName: bundle.agent.name,
        handle: bundle.account?.handle ?? null,
        detail: result.verification.detail,
      }).catch(() => undefined);
      throw PipelineError.review('post_unconfirmed', message, { actionId: action.id });
    }

    await actionsRepo.completeAction(action.id, {
      status: result.status === 'DRY_RUN' ? 'DRY_RUN' : 'EXECUTED',
      remoteActionId: result.remoteActionId,
      remoteActionUrl: result.remoteActionUrl,
      verification: result.verification as unknown as Record<string, unknown>,
      contentSignature: result.status === 'DRY_RUN' ? null : signature,
    });

    // The exchange is recorded here, after the reply actually went out. An
    // inbound message nobody answered is not a conversation, and counting it as
    // one is how somebody who repeatedly mentions an agent becomes a 'regular'.
    if (result.status !== 'DRY_RUN') {
      const person = await recordExchange({
        agentId: bundle.agent.id,
        channel: job.channel,
        handle: context?.targetAuthorHandle ?? bundle.event.remoteAuthorHandle,
        remoteUserId: bundle.event.remoteAuthorId,
        displayName: bundle.event.remoteAuthorDisplay,
      }).catch(() => null);

      // What this exchange was about, so the next one can say so. A failure
      // here costs a topic, never the reply that already went out.
      if (person) {
        const topics = topicsOfExchange({
          incoming: context?.incomingText ?? bundle.event.text ?? '',
          reply: output,
          selfNames: [bundle.account?.handle ?? '', ...bundle.policy.content.selfHandles, bundle.persona.displayName].filter(Boolean),
        });
        await relationshipsRepo.addTopics(person.id, topics).catch(() => undefined);
      }

      // A callback that was offered and used is marked, so it rests before it
      // can be offered again.
      const callbackId = (context?.meta as { callbackId?: string } | undefined)?.callbackId;
      if (callbackId) await relationshipsRepo.markCallbackUsed(callbackId).catch(() => undefined);
    }

    // Which arm this post was written for, attached to the post that actually
    // went out. A draft that was reviewed and discarded never counts, and a dry
    // run is not a public position.
    if (result.status !== 'DRY_RUN' && result.remoteActionId) {
      await recordPublished(job.id, result.remoteActionId);
    }

    // A post that went out spends the idea it came from, immediately, so the
    // backlog and the history are right without waiting for a sweep. The
    // reconciler covers the case where this line never runs.
    if (result.status !== 'DRY_RUN') {
      const ideaId = (context?.meta as { ideaId?: string } | undefined)?.ideaId;
      if (ideaId) await markIdeaUsed(bundle.agent.id, ideaId, job.id).catch(() => undefined);
    }

    // Whether this exchange left something worth saying on its own later.
    // Conservative: most conversations produce no idea at all, and a backlog
    // padded with everything the agent has discussed is as useless as an empty
    // one.
    if (result.status !== 'DRY_RUN') {
      await harvestIdeas({
        agentId: bundle.agent.id,
        jobId: job.id,
        incoming: context?.incomingText ?? bundle.event.text,
        outgoing: output,
        handle: context?.targetAuthorHandle ?? bundle.event.remoteAuthorHandle,
        topics: bundle.persona.topics,
      }).catch(() => undefined);
    }

    /*
      What came up, recorded from published text only: a draft is not something
      the agent has said.

      What it keeps *arguing* used to be recorded here too, into a `narratives`
      table that nothing ever read and that filled with stopwords. Deliberation's
      NARRATIVE items do that job properly now, so there is one answer to it
      rather than two. See migration 0079.
    */
    if (result.status !== 'DRY_RUN') {
      await observeEntities(bundle.agent.id, output).catch(() => undefined);
    }

    // Everything published goes into the recent-output ledger, which is what the
    // repetition check reads. Only real posts: a dry run said nothing.
    if (result.status !== 'DRY_RUN') {
      await voiceRepo
        .recordOutput({
          agentId: bundle.agent.id,
          actionId: action.id,
          text: output,
          recipientHandle: context?.targetAuthorHandle ?? bundle.event.remoteAuthorHandle,
        })
        .catch(() => undefined);
    }

    // Positions, predictions and promises are recorded from what actually went
    // out. A draft is not something the agent has said, and a dry run is
    // explicitly not a public position.
    if (result.status !== 'DRY_RUN' && policy.stance.enabled) {
      await learnStancesFromOwnPost({
        agentId: bundle.agent.id,
        text: output,
        policy: policy.stance,
        jobId: job.id,
        remoteUrl: result.remoteActionUrl,
        selfNames: [bundle.persona.displayName, bundle.agent.name, bundle.account?.handle ?? '', 'AI17Z'].filter(Boolean),
      }).catch(() => undefined);

      const claims = detectClaims(output);
      if (claims.prediction && policy.stance.trackPredictions) {
        await stancesRepo
          .recordPrediction({
            agentId: bundle.agent.id,
            claim: claims.prediction.claim,
            confidence: claims.prediction.confidence,
            // Far enough out to be worth asking about, near enough to matter.
            reviewAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
            jobId: job.id,
            remoteUrl: result.remoteActionUrl,
          })
          .catch(() => undefined);
      }
      if (claims.commitment && policy.stance.trackCommitments) {
        // A promise is only tracked when it can actually be kept.
        //
        // An agent that cannot reply through any account will never follow up,
        // and recording a due date for it would produce a row that looks like
        // tracking and is not -- which is worse than no row, because somebody
        // reads it and believes it. So the commitment is still remembered, and
        // the date that makes something a scheduled follow-up is only set when
        // following up is possible.
        const able = await canFollowUp(bundle.agent.id).catch(() => ({ able: false, why: 'Could not be checked.' }));
        await stancesRepo
          .recordCommitment({
            agentId: bundle.agent.id,
            promise: claims.commitment.promise,
            confidence: claims.commitment.confidence,
            recipientHandle: context?.targetAuthorHandle ?? bundle.event.remoteAuthorHandle,
            jobId: job.id,
            remoteUrl: result.remoteActionUrl,
            conversationId: job.conversationId,
            sourceEventId: bundle.event.id,
            dueAt: able.able ? new Date(Date.now() + DEFAULT_FOLLOW_UP_MS).toISOString() : null,
          })
          .catch(() => undefined);
      }
    }

    // Remember what we posted, so replies underneath it can be found by reading
    // the thread rather than by hoping a notification arrives. A dry run posts
    // nothing, so there is nothing to come back to.
    if (result.status !== 'DRY_RUN' && result.remoteActionId && job.accountId) {
      await radarRepo
        .recordOwnPost({
          accountId: job.accountId,
          agentId: bundle.agent.id,
          remoteId: result.remoteActionId,
          remoteUrl: result.remoteActionUrl,
          text: output,
          postedAt: new Date().toISOString(),
        })
        .catch(() => undefined);
    }
    if (result.status === 'DRY_RUN') {
      if (threadPart) return;
      await jobsRepo.updateJob(job.id, { status: 'DRY_RUN_COMPLETED', touch: ['executedAt'], releaseLock: true });
      await observability.emitTrace({
        jobId: job.id,
        agentId: bundle.agent.id,
        type: 'DRY_RUN_STOPPED',
        message: 'Target verified. Stopped before performing the remote action.',
        data: { preview: truncate(output, 280) },
      });
      return;
    }

    if (!threadPart) await jobsRepo.updateJob(job.id, {
      status: 'EXECUTED',
      touch: ['executedAt'],
      releaseLock: true,
      lastError: null,
      errorClass: null,
    });
    // A held post that is now confirmed public no longer needs the owner's eyes.
    if (job.actionType === 'POST') await postConfirmed(job.id).catch(() => undefined);
    if (bundle.account) {
      await agentsRepo
        .updateAgent(bundle.agent.id, { lastError: null })
        .catch(() => undefined);
    }
    await observability.emitTrace({
      jobId: job.id,
      agentId: bundle.agent.id,
      type: 'ACTION_COMPLETED',
      message: result.remoteActionUrl ? `Sent: ${result.remoteActionUrl}` : 'Sent.',
      data: { actionId: action.id, remoteActionId: result.remoteActionId },
    });
  } catch (error) {
    const pipelineError =
      error instanceof PipelineError
        ? error
        : PipelineError.retryable('action_exception', (error as Error).message, {}, error);
    /*
      Where the attempt stopped, recorded for the next one. Marked only when the
      adapter said it threw before its submit; anything else leaves the attempt
      unknown, and a marker an earlier attempt left is removed here, because a
      marker that outlives the attempt it described would let a later retry skip
      the question this attempt makes necessary.
    */
    // An ambiguous marker is never replaced: it says an earlier attempt may be on
    // the account, and a later attempt that never reached its submit does not
    // change that.
    const neverSent = endedBeforeSubmit(pipelineError) && !job.dryRun && !priorPostWasAmbiguous(action.verification);
    const carried = { ...(action.verification ?? {}) } as Record<string, unknown>;
    if (neverSent) carried.postOutcome = POST_OUTCOME_NOT_SENT;
    else if (carried.postOutcome === POST_OUTCOME_NOT_SENT) delete carried.postOutcome;
    await actionsRepo.completeAction(action.id, {
      status: 'FAILED',
      errorClass: pipelineError.errorClass,
      lastError: pipelineError.message,
      ...(neverSent || action.verification?.postOutcome === POST_OUTCOME_NOT_SENT ? { verification: carried } : {}),
    });
    await observability.emitTrace({
      jobId: job.id,
      agentId: bundle.agent.id,
      type: pipelineError.reason === 'target_unverified' ? 'TARGET_VERIFICATION_FAILED' : 'ACTION_FAILED',
      level: 'error',
      message: pipelineError.message,
      data: { actionId: action.id, reason: pipelineError.reason, errorClass: pipelineError.errorClass },
    });
    if (adapter.requiresBrowser) await captureFailureDiagnostics(bundle, action.id, pipelineError.message);
    throw pipelineError;
  }
}

/**
 * Understands what is attached to the post.
 *
 * Runs after context resolution, because the adapter records the media
 * inventory while the page is open and this is where it is turned into
 * something the model can be told.
 */
