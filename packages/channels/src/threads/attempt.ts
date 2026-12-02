/**
 * What the profile held before an attempt, written down so a post can be proved new.
 *
 * Threads gives a post no address until it exists, so the only way to say that a
 * post on the profile is the one this attempt made, and not an older one with the
 * same words, is to know which posts were there first. An account that opens
 * every weekly report the same way would otherwise have a refused post confirmed
 * under last week's address, and a recovery would report an action that never
 * happened as done.
 *
 * The note is recorded **before** anything irreversible and kept with the
 * attempt by the runtime, so a worker that dies mid-post leaves it behind for
 * whoever recovers. Without it nothing can be proved, and a match is treated as
 * unknown: held for the owner, never success and never a reason to send again.
 */

export const ATTEMPT_NOTE_KIND = 'threads.profile_before_post';

/** More than any profile read returns, so a note cannot grow without bound. */
const MAX_CODES = 200;

export function attemptNote(handle: string, ownCodes: readonly string[]): Record<string, unknown> {
  return { kind: ATTEMPT_NOTE_KIND, handle, codes: ownCodes.slice(0, MAX_CODES) };
}

/**
 * The codes the profile held beforehand, or null when they are not known.
 *
 * Null for a missing note, a note of another kind, one written for another
 * account, or one that is not shaped as written. An unknown baseline is not an
 * empty one: an empty set says "this account had no posts", which would let any
 * match look new.
 */
export function baselineFrom(note: Record<string, unknown> | null | undefined, handle: string): ReadonlySet<string> | null {
  if (!note || note.kind !== ATTEMPT_NOTE_KIND || note.handle !== handle || !Array.isArray(note.codes)) return null;
  if (!note.codes.every((code) => typeof code === 'string')) return null;
  return new Set(note.codes as string[]);
}
