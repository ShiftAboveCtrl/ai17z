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
 * moment the attempt started (the `datetime` on the post's own time element, with
 * an explicit zone), measured against a clock this process wrote down before it
 * typed anything. The baseline of posts already seen stays as an extra filter,
 * never as the proof. A post with no readable time, or one made before the bound,
 * is never success: it is held for the owner and never a reason to send again.
 *
 * **No allowance is made for the two clocks disagreeing.** One was tried, and it
 * let an identical post the owner made a minute before the attempt, which the
 * first read of the profile had not drawn, stand in for an attempt that was
 * refused. The clock cannot be told from the post being older, so a matching post
 * made shortly before the start is *held with its address* instead: neither
 * success nor a reason to send again. Holding is the safe direction if Threads'
 * clock runs behind this machine's.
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
 * How far before the recorded start a matching post is held instead of ignored.
 *
 * A post made inside this window cannot be shown to be this attempt's, and cannot
 * be shown not to be: it is held for the owner, never confirmed. Anything earlier
 * than this is plainly an older post and is ignored. Two minutes is more than a
 * synchronised clock is out by, so a post that is truly this attempt's, stamped by
 * a clock that runs behind, is held and not lost.
 */
export const HELD_BEFORE_START_MS = 2 * 60_000;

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
 * An ISO 8601 date and time with an explicit zone: `Z`, or `+hh:mm` / `-hh:mm`.
 *
 * Without a zone `Date.parse` supplies the time zone of the process, so the same
 * attribute reads as different instants on different machines, and a post made
 * six hours ago in UTC can look current on a worker running in Chicago. A time
 * that does not say what zone it is in is not evidence of when a post was made.
 */
const ZONED_ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/i;

/** The instant a post says it was created, or null when it does not say so unambiguously. */
export function createdAtMs(createdAt: string | null | undefined): number | null {
  if (!createdAt || !ZONED_ISO.test(createdAt.trim())) return null;
  const made = Date.parse(createdAt.trim());
  return Number.isFinite(made) ? made : null;
}

/**
 * What a post's own time says about the attempt.
 *
 * - `new`: created at or after the start. The only thing that can confirm.
 * - `near`: created inside the window just before it. Held, never confirmed.
 * - `older`: created earlier. Plainly not this attempt's, and ignored.
 * - `unknown`: no time, or one with no zone or that does not parse. Never confirms.
 */
export type Timing = 'new' | 'near' | 'older' | 'unknown';

export function timingOf(createdAt: string | null | undefined, startedAt: number): Timing {
  const made = createdAtMs(createdAt);
  if (made === null || !Number.isFinite(startedAt)) return 'unknown';
  if (made >= startedAt) return 'new';
  return made >= startedAt - HELD_BEFORE_START_MS ? 'near' : 'older';
}
