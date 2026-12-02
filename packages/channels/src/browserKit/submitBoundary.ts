import { PipelineError } from '@xbam/shared';

/**
 * Where an attempt to post stopped: before the submit, or from it onwards.
 *
 * The executor cannot see inside an adapter. When an attempt throws it has to
 * choose between two opposite readings of the same failure: "it may have
 * reached the account, so never send it again unasked" and "nothing left the
 * machine, so trying again cannot post twice". Only the adapter knows which
 * one is true, and it knows exactly: the moment it first asks the page to
 * submit is the line between them.
 *
 * Before that line an error is provably harmless to retry: the text was never
 * sent. From that line on, nothing can be said, so an error is left unmarked
 * and the executor keeps treating it as possibly sent.
 *
 * The mark is a key in `PipelineError.data`, so it survives the error being
 * rethrown through any number of layers, and an unmarked error is exactly what
 * every adapter threw before this existed.
 */
export const BEFORE_SUBMIT = 'beforeSubmit';

/** True when an adapter said the attempt ended before anything was submitted. */
export function endedBeforeSubmit(error: unknown): boolean {
  return error instanceof PipelineError && error.data[BEFORE_SUBMIT] === true;
}

/**
 * Marks an error as thrown before the submit, classified the way the executor
 * would have classified it: anything that is not already a `PipelineError` is
 * retryable, which is what `executeAction`'s catch does with it.
 */
export function markBeforeSubmit(error: unknown): PipelineError {
  if (error instanceof PipelineError) {
    // In place, so the identity, stack and cause the caller already holds stay.
    error.data[BEFORE_SUBMIT] = true;
    return error;
  }
  const message = error instanceof Error ? error.message : String(error);
  return PipelineError.retryable('action_exception', message, { [BEFORE_SUBMIT]: true }, error);
}

/**
 * Tracks whether an attempt has reached its submit, and marks what is thrown
 * until it does.
 *
 * `cross()` is called immediately before the first thing that could submit: not
 * after it, because a click that landed and then reported a failure is exactly
 * the case the boundary exists for. `guard()` wraps the whole attempt, lease
 * acquisition included, because a browser that would not open is as plainly
 * "nothing was sent" as a composer that would not type.
 */
export function submitBoundary(): {
  cross: () => void;
  crossed: () => boolean;
  guard: <T>(attempt: () => Promise<T>) => Promise<T>;
} {
  let crossed = false;
  return {
    cross: () => {
      crossed = true;
    },
    crossed: () => crossed,
    guard: async <T>(attempt: () => Promise<T>): Promise<T> => {
      try {
        return await attempt();
      } catch (error) {
        throw crossed ? error : markBeforeSubmit(error);
      }
    },
  };
}
