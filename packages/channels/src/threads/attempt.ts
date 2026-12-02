/**
 * What is known about an attempt before it happens, written down so a post can be proved new.
 *
 * Threads gives a post no address until it exists, so the only way to say that a
 * post on the profile is the one this attempt made, and not an older one with the
 * same words, is evidence about the post itself.
 *
 * **Newness rests on positive evidence and never on absence.** The first version
 * recorded which posts one read of the profile showed, and treated any other post
 * as new. A profile that is still drawing, or shows only the newest twenty, omits
 * posts that exist, so an older post with the very same words that drew a moment
 * later was confirmed as the post this attempt made. Absence from a snapshot says
 * nothing about when a post was made.
 *
 * So a post counts only if the page itself says it was created at or after the
 * moment the attempt started (the `datetime` on the post's own time element),
 * measured against a clock this process wrote down before it typed anything. The
 * baseline of posts already seen stays as an extra filter, never as the proof. A
 * post with no readable time, or one made before the bound, is never success: it
 * is held for the owner and never a reason to send again.
 *
 * The note is recorded **before** anything irreversible and kept with the
 * attempt by the runtime, so a worker that dies mid-post leaves it behind for
 * whoever recovers. Without it nothing can be proved, and a match is treated as
 * unknown.
 */

export const ATTEMPT_NOTE_KIND = 'threads.attempt_start';

/** More than any profile read returns, so a note cannot grow without bound. */
const MAX_CODES = 200;

/**
 * How far before the recorded start a post's own time may fall and still count.
 *
 * The two clocks are Threads' and this machine's, and a machine's can be a
 * little wrong. Two minutes is more than a synchronised clock drifts and well
 * under the gap between a post an account made earlier and one it is making now,
 * since an account that sent the same words inside the last two minutes would
 * have been stopped by the duplicate check before it got here. A post that old is
 * held, not confirmed, if it is the only match: that is the cost of being wrong
 * in the safe direction.
 */
export const CREATED_AFTER_SKEW_MS = 2 * 60_000;

export interface Attempt {
  /** Own posts a read of the profile showed beforehand. An extra filter, never the proof. */
  baseline: ReadonlySet<string>;
  /** When the attempt began, in epoch milliseconds, by the clock of the process that wrote it. */
  startedAt: number;
}

export function attemptNote(handle: string, ownCodes: readonly string[], startedAt: number): Record<string, unknown> {
  return { kind: ATTEMPT_NOTE_KIND, handle, codes: ownCodes.slice(0, MAX_CODES), startedAt };
}

/**
 * What an attempt wrote down, or null when it cannot be relied on.
 *
 * Null for a missing note, a note of another kind, one written for another
 * account, one with no usable start time, or one that is not shaped as written.
 * An unknown attempt is not an empty one: nothing can be proved from it, so a
 * recovery reads it as "cannot tell".
 */
export function attemptFrom(note: Record<string, unknown> | null | undefined, handle: string): Attempt | null {
  if (!note || note.kind !== ATTEMPT_NOTE_KIND || note.handle !== handle || !Array.isArray(note.codes)) return null;
  if (!note.codes.every((code) => typeof code === 'string')) return null;
  if (typeof note.startedAt !== 'number' || !Number.isFinite(note.startedAt) || note.startedAt <= 0) return null;
  return { baseline: new Set(note.codes as string[]), startedAt: note.startedAt };
}

/**
 * Whether a post's own time says it was made when this attempt could have made it.
 *
 * False for no time, a time that does not parse, and a time before the bound.
 * Only a readable time at or after the start, less the skew, is evidence.
 */
export function createdSince(createdAt: string | null | undefined, startedAt: number): boolean {
  if (!createdAt) return false;
  const made = Date.parse(createdAt);
  return Number.isFinite(made) && made >= startedAt - CREATED_AFTER_SKEW_MS;
}
