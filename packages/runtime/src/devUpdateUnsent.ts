import { actions as actionsRepo, observability, type DevUpdateRow } from '@xbam/database';
import { priorPostWasNotSent } from './postReadBack';

/**
 * Whether a failed development update provably never reached the account.
 *
 * A sender that is told its update failed must be able to send it again, and the
 * duplicate rules (same title, same post, same cited release) exist to stop an
 * update being announced twice. Both are right, and they meet at one question:
 * did the failed one ever go out? A failure the owner has to look at on the
 * account (an unconfirmed submit, a thread with a part already published) is
 * never answered "no" here. Only these are:
 *
 * - **Marked.** Every action the update's job made is FAILED and carries the
 *   `NOT_SENT` marker the executor writes when the adapter says it threw before
 *   its submit. A single action that is anything else (executed, still running,
 *   failed without the marker, an ambiguous submit) refuses the whole update.
 * - **Before the marker existed.** One post, whose traces show every attempt
 *   that started ending in an error that only the opening and typing steps
 *   throw, and none that completed or was skipped as already sent. The
 *   2026-12-02 update that never got past typing is of this kind.
 *
 * Absence of evidence is "no". A job that was removed, an action row that is
 * missing, or traces that cannot be read all leave the update where it was.
 */
export async function neverReachedAccount(row: DevUpdateRow): Promise<boolean> {
  if (row.status !== 'FAILED' || !row.jobId) return false;
  const actions = (await actionsRepo.listJobActions(row.jobId)).filter((a) => !a.dryRun);
  if (actions.length === 0) return false;
  if (actions.some((a) => a.status !== 'FAILED')) return false;
  if (actions.every((a) => priorPostWasNotSent(a.verification))) return true;

  // The earlier rule, for an update that failed before the marker was written.
  if (row.parts || actions.length !== 1) return false;
  if (actions.some((a) => (a.verification as { postOutcome?: unknown } | null)?.postOutcome !== undefined)) return false;
  const trace = await observability.listTrace(row.jobId).catch(() => null);
  if (!trace) return false;
  const started = trace.filter((t) => t.type === 'ACTION_STARTED').length;
  const stoppedBeforeSubmit = trace.filter(
    (t) => t.type === 'ACTION_FAILED' && PRE_SUBMIT_REASONS.has(String((t.data as { reason?: unknown } | null)?.reason ?? '')),
  ).length;
  const finished = trace.some((t) => t.type === 'ACTION_COMPLETED' || t.type === 'ACTION_SKIPPED_DUPLICATE');
  return started > 0 && started === stoppedBeforeSubmit && !finished;
}

/**
 * Reasons only the steps before a post's submit throw: the composer not opening,
 * not accepting input, not holding the whole draft, or not enabling Post. Each
 * comes from `fillComposer`, `readyForTyping`, `postOwn` before it submits, or
 * `requirePostButton`, and none can be raised once Post has been pressed (from
 * there the adapter returns an unconfirmed result instead of throwing).
 */
const PRE_SUBMIT_REASONS: ReadonlySet<string> = new Set([
  'composer_typing_timeout',
  'composer_text_mismatch',
  'composer_empty',
  'composer_not_visible',
  'composer_not_editable',
  'composer_not_focused',
  'composer_did_not_open',
  'post_button_disabled',
]);
