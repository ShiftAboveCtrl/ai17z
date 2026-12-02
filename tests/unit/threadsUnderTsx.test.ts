import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * The Threads reader, run the way the installed worker runs it.
 *
 * Vitest compiles TypeScript differently from tsx, and the difference is what
 * broke the first version of the read-back: tsx keeps function names, which wraps
 * every named function in a `__name(...)` helper, and a function serialised into
 * the browser took that reference with it into a page that has no such helper.
 * Every profile read threw there and was reported as an empty profile, so every
 * post that went out was held for review. A test that stays inside Vitest cannot
 * see that, so these start a child process on `node --import tsx`, which is how
 * `scripts/supervise-worker.mts` starts the worker, and read what it printed.
 *
 * The page is a local simulator answering every request. Nothing reaches
 * threads.com.
 */

const root = fileURLToPath(new URL('../..', import.meta.url));
const script = fileURLToPath(new URL('../support/threadsUnderTsx.mts', import.meta.url));

function runUnderTsx(scenario: string): Record<string, unknown> {
  const child = spawnSync(process.execPath, ['--import', 'tsx', script, scenario], {
    cwd: root,
    encoding: 'utf8',
    timeout: 120_000,
    // Scrubbed of the test runner's own settings: this is a worker, not a test.
    env: { ...process.env, VITEST: undefined, NODE_ENV: undefined },
  });
  const line = child.stdout.split('\n').find((candidate) => candidate.startsWith('RESULT '));
  expect(line, `no result line.\nstdout: ${child.stdout}\nstderr: ${child.stderr}`).toBeDefined();
  return JSON.parse(line!.slice('RESULT '.length)) as Record<string, unknown>;
}

describe('the Threads reader under tsx, as the worker runs it', () => {
  it('reads the posts off a profile', () => {
    const out = runUnderTsx('read');
    expect(out.posts).toEqual([
      ['someone_test', 'C8aBcD3eFgH'],
      ['other_person', 'Zx9YwVuTsRq'],
      ['someone_test', 'D1xYzAbCdEf'],
    ]);
    expect(out.escaped).toEqual([]);
  }, 150_000);

  it('reads back an accepted post, so it is confirmed and not held', () => {
    const out = runUnderTsx('accepted');
    expect(out.remoteActionId).toMatch(/^Fake/);
    expect(out.evidence).toMatchObject({ readBackConfirmed: true, draftExact: true });
    // And the profile was written down first.
    expect(out.notes).toBe(1);
    expect(out.escaped).toEqual([]);
  }, 150_000);
});
