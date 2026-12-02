import { describe, expect, it } from 'vitest';
import { PipelineError } from '@xbam/shared';
import { BEFORE_SUBMIT, endedBeforeSubmit, markBeforeSubmit, submitBoundary } from '@xbam/channels';

/**
 * The line between "nothing left the machine" and "it may have".
 *
 * The executor retries an attempt that ended before its submit without asking
 * the account, so this mark is the one thing standing between a retry and a
 * second post. It must be set only by an error thrown before the boundary was
 * crossed, and never by one thrown after.
 */

describe('marking an error as ended before the submit', () => {
  it('keeps the same error, class and reason, and adds the mark', () => {
    const error = PipelineError.permanent('post_too_long_for_network', 'Too long.', { chars: 9 });
    const marked = markBeforeSubmit(error);
    expect(marked).toBe(error);
    expect(marked).toMatchObject({ errorClass: 'PERMANENT', reason: 'post_too_long_for_network', data: { chars: 9, [BEFORE_SUBMIT]: true } });
    expect(endedBeforeSubmit(marked)).toBe(true);
  });

  it('classifies anything else the way the executor would, as retryable', () => {
    const marked = markBeforeSubmit(new Error('browser would not open'));
    expect(marked).toBeInstanceOf(PipelineError);
    expect(marked).toMatchObject({ errorClass: 'RETRYABLE', reason: 'action_exception', message: 'browser would not open' });
    expect(endedBeforeSubmit(marked)).toBe(true);
  });

  it('is not something an unmarked error, a plain error or a string can have', () => {
    expect(endedBeforeSubmit(PipelineError.retryable('composer_typing_timeout', 'x'))).toBe(false);
    expect(endedBeforeSubmit(new Error('x'))).toBe(false);
    expect(endedBeforeSubmit('beforeSubmit')).toBe(false);
    expect(endedBeforeSubmit(null)).toBe(false);
  });
});

describe('a submit boundary', () => {
  it('marks what is thrown before it is crossed', async () => {
    const boundary = submitBoundary();
    const error = await boundary
      .guard(async () => {
        throw PipelineError.retryable('composer_empty', 'The composer was empty.');
      })
      .catch((e: unknown) => e);
    expect(endedBeforeSubmit(error)).toBe(true);
    expect(boundary.crossed()).toBe(false);
  });

  it('marks a plain error thrown before it is crossed, so a browser that would not open counts', async () => {
    const error = await submitBoundary()
      .guard(async () => {
        throw new Error('no browser');
      })
      .catch((e: unknown) => e);
    expect(endedBeforeSubmit(error)).toBe(true);
  });

  it('never marks what is thrown after it is crossed', async () => {
    const boundary = submitBoundary();
    const error = await boundary
      .guard(async () => {
        boundary.cross();
        throw PipelineError.retryable('network_blip', 'The channel did not answer.');
      })
      .catch((e: unknown) => e);
    expect(endedBeforeSubmit(error)).toBe(false);
    expect(boundary.crossed()).toBe(true);
  });

  it('is crossed for good: a later nested guard cannot mark a post that may be live', async () => {
    const boundary = submitBoundary();
    const error = await boundary
      .guard(async () => {
        await boundary.guard(async () => boundary.cross());
        throw new Error('read-back failed');
      })
      .catch((e: unknown) => e);
    expect(endedBeforeSubmit(error)).toBe(false);
  });

  it('returns what the attempt returned', async () => {
    await expect(submitBoundary().guard(async () => 7)).resolves.toBe(7);
  });
});
