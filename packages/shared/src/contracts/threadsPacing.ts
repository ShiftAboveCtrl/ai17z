import type { RadarSourceKind } from './radar';
import type { XReadPace } from './xPacing';

/**
 * How often AI17Z may ask Threads for each kind of page.
 *
 * The one place this is decided for Threads, for the reason `X_READ_PACING`
 * gives for X: a pace chosen beside the code that polls is one nobody can tune
 * or test.
 *
 * **Slower than X on purpose, and not measured.** X's table came from a live
 * installation that was refused at 30, 60 and 90 seconds and stayed healthy at
 * 300 and 600. Nothing like that exists for Threads: this was written without a
 * signed-in Threads account to measure against. Threads belongs to Meta, whose
 * web apps are known for refusing a signed-in session that behaves like a
 * script, and a refused account is one an owner may not get back. With nothing
 * measured the only defensible choice is to start well under what X tolerates
 * and let a measurement raise it. Every floor here is at least twice the same
 * kind's floor on X (`tests/unit/threadsProfile.test.ts` pins that), so a
 * future change that speeds Threads up has to say, in a failing test, that it
 * did.
 *
 * Nothing reads Threads on a schedule yet: this slice publishes one post and
 * reads it back, and `defaultRadar` for Threads is empty. The table exists now
 * so that the day a Threads reader is added it has a pace to ask for, and so
 * `effectiveReadInterval` has an answer for the channel instead of silently
 * returning "no pacing".
 *
 * `default` is what a new source is created with. `floor` is the fastest any
 * source of that kind will actually poll, whatever its configuration says.
 */
export const THREADS_READ_PACING: Record<Exclude<RadarSourceKind, 'market_signal'>, XReadPace> = {
  notifications: { defaultSeconds: 300, floorSeconds: 180, search: false },
  mention_search: { defaultSeconds: 900, floorSeconds: 900, search: true },
  reply_search: { defaultSeconds: 1500, floorSeconds: 1200, search: true },
  own_threads: { defaultSeconds: 900, floorSeconds: 600, search: false },
  tracked_account: { defaultSeconds: 900, floorSeconds: 600, search: false },
  tracked_keyword: { defaultSeconds: 3600, floorSeconds: 1800, search: true },
  persona_discovery: { defaultSeconds: 7200, floorSeconds: 1800, search: true },
};
