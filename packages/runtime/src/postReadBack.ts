import type { ActionResult } from '@xbam/channels';

/**
 * Whether an original post has proof that it is public.
 *
 * A post has no target to look at afterwards, so the evidence is the remote's
 * own id or address for it, read back from the account. A submit that returned
 * and a composer that closed are what the legacy poster reported as success;
 * neither is evidence on its own, and the X adapter says so by returning no id
 * with `readBackConfirmed: false` when it could not find the post.
 *
 * An adapter that states `readBackConfirmed: false` is believed even if it also
 * supplied an id, because it is the only party that knows how the id was got.
 *
 * A post that was sent with files has to be read back carrying them. A post
 * found on the timeline without its picture is not the post that was approved,
 * and the adapter states whether it saw the files (`mediaConfirmed`); anything
 * but an explicit `true` is unconfirmed, so an adapter that forgets to look
 * cannot pass for one that looked.
 */
export function postHasReadBack(
  result: Pick<ActionResult, 'remoteActionId' | 'remoteActionUrl' | 'verification'>,
  sent: { media?: number } = {},
): boolean {
  const evidence = result.verification?.evidence as { readBackConfirmed?: unknown; mediaConfirmed?: unknown } | undefined;
  if (evidence?.readBackConfirmed === false) return false;
  if ((sent.media ?? 0) > 0 && evidence?.mediaConfirmed !== true) return false;
  return Boolean(result.remoteActionId || result.remoteActionUrl);
}

/** Marker on the action row's verification, so a later attempt knows what came before it. */
export const POST_OUTCOME_AMBIGUOUS = 'AMBIGUOUS';

/** True when an action row records an earlier post attempt nobody could confirm. */
export function priorPostWasAmbiguous(verification: Record<string, unknown> | null | undefined): boolean {
  return verification?.postOutcome === POST_OUTCOME_AMBIGUOUS;
}

/**
 * Marker for an attempt that ended before the adapter asked the page to submit.
 *
 * Set only from an error the adapter itself marked (`endedBeforeSubmit` in
 * `@xbam/channels`): it threw before the first thing that could send, so the
 * text never left the machine and the account cannot hold it. That is the one
 * failure a retry may proceed after without asking the account, because there
 * is nothing on the account to find. It is written by the attempt's own failure
 * and removed by the next failure that was not marked, so it can only ever
 * describe the attempt immediately before the one being made.
 */
export const POST_OUTCOME_NOT_SENT = 'NOT_SENT';

/** True when the last attempt on an action row provably ended before its submit. */
export function priorPostWasNotSent(verification: Record<string, unknown> | null | undefined): boolean {
  return verification?.postOutcome === POST_OUTCOME_NOT_SENT;
}
