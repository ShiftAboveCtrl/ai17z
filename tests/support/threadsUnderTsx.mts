import { FakeThreads, ME } from './fakeThreads';
import { publishOnPage } from '../../packages/channels/src/threads/composer';
import { readPosts } from '../../packages/channels/src/threads/page';

/**
 * Runs the Threads reader and publisher the way the installed worker runs
 * them: from TypeScript source, under tsx.
 *
 * Vitest compiles with a different esbuild configuration from tsx, and the
 * difference is exactly the kind that breaks code sent into a page. tsx keeps
 * function names, which makes esbuild wrap every named function it sees in a
 * `__name(...)` helper, and a function serialised into the browser takes that
 * reference with it into a page where the helper does not exist. Every read of
 * a profile then throws inside the page and is reported as an empty one, so a
 * post that went out is held for review. A test run under Vitest cannot see
 * that, so this script is started as a child process by
 * `tests/unit/threadsUnderTsx.test.ts` and prints what it found as one line of
 * JSON.
 *
 * Everything is answered by the local simulator: nothing reaches threads.com.
 */
const scenario = process.argv[2] ?? 'accepted';

const fake = await FakeThreads.start();
try {
  const page = await fake.page();
  const output: Record<string, unknown> = {};

  if (scenario === 'read') {
    await page.goto(`https://www.threads.com/@${ME}`, { waitUntil: 'domcontentloaded' });
    output.posts = (await readPosts(page)).map((post) => [post.authorHandle, post.code]);
  } else {
    const verification = {
      verified: true,
      detail: 'Signed in.',
      targetRef: null,
      targetUrl: null,
      targetAuthorHandle: ME,
      evidence: {},
    };
    const notes: unknown[] = [];
    const result = await publishOnPage(page, {
      text: 'A note published through tsx, to prove the profile can be read back.',
      me: [ME],
      verification,
      recordAttempt: async (note) => {
        notes.push(note);
      },
      readBack: { waitBeforeLookMs: () => 50, reloads: 2 },
      waits: { composerCloseMs: 2_000, afterSubmitMs: 50 },
    });
    output.remoteActionId = result.remoteActionId;
    output.evidence = result.verification.evidence;
    output.notes = notes.length;
  }
  output.escaped = fake.escaped;
  process.stdout.write(`RESULT ${JSON.stringify(output)}\n`);
} finally {
  await fake.stop();
}
