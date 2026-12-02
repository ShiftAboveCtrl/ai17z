import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { PipelineError } from '@xbam/shared';
import { accounts, actions, agents, capabilities, jobs, query } from '@xbam/database';
import { markBeforeSubmit, mockAdapter } from '@xbam/channels';
import { reconcileDevUpdates, runDevUpdates } from '@xbam/runtime';
import { buildServer } from '../../apps/api/src/server';
import { installHarness } from '../support/harness';
import { createFixture } from '../support/fixtures';
import { uniqueSuffix } from '../support/db';
import { drainAgentJobs, makeDue } from '../support/runner';

installHarness();

/**
 * A development update sent as a thread, one original post and replies to the
 * previous published part, when a part fails before it is submitted.
 *
 * The single post case is in devUpdatePreSubmit.test.ts. Here the same rules
 * have to hold per part: a part that never left the machine is retried and the
 * thread resumes from it, a part that may have left is still held, and a failed
 * update that provably sent nothing can be submitted again as a thread.
 *
 * Every account is `mock`; nothing here reaches X.
 */

let app: FastifyInstance;
beforeAll(async () => {
  app = await buildServer();
  await app.ready();
});
afterAll(async () => {
  await app?.close();
});
afterEach(() => {
  vi.restoreAllMocks();
});

type Json = Record<string, any>;

interface Ctx {
  agentId: string;
  accountId: string;
  owner: { authorization: string };
}

const parts = [
  'Beta 1.01 is out and publishes long posts, so a release is told in one place.',
  'A long update used to be cut off while it was typed, and now the whole text goes in.',
  'Each later section replies to the previous published section so the story stays in order.',
];

async function setup(): Promise<{ ctx: Ctx; token: string }> {
  const fixture = await createFixture();
  await agents.updateAgent(fixture.agentId, { state: 'ACTIVE' });
  const account = await accounts.createAccount({ ownerId: fixture.ownerId, channel: 'mock', handle: `thr_${uniqueSuffix()}` });
  await accounts.linkAgentAccount({ agentId: fixture.agentId, accountId: account.id, actionType: 'POST' });
  await capabilities.grant(fixture.agentId, account.id, 'REPLY');
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: fixture.ownerEmail, password: 'test-password-1234' } });
  const ctx: Ctx = { agentId: fixture.agentId, accountId: account.id, owner: { authorization: `Bearer ${(login.json() as Json).data.token}` } };
  const created = await app.inject({
    method: 'POST',
    url: '/api/dev-updates/projects',
    headers: ctx.owner,
    payload: { projectKey: 'ai17z', displayName: 'AI17Z', agentId: ctx.agentId, accountId: ctx.accountId, mode: 'AUTO', rehearse: false, minSpacingMinutes: 30 },
  });
  expect(created.statusCode, created.body).toBe(201);
  return { ctx, token: (created.json() as Json).data.senderToken };
}

const facts = (overrides: Json = {}): Json => ({
  projectKey: 'ai17z',
  kind: 'RELEASE',
  title: 'Beta 1.01 is out with long posts',
  summary: 'The release publishes long posts and a faster install.',
  why: 'Longer updates no longer have to be split across posts by hand.',
  evidence: [{ type: 'RELEASE', ref: 'v1.0.0-beta.101', detail: 'Beta 1.01' }],
  disclosure: 'PUBLIC',
  ...overrides,
});

const submit = (token: string, body: Json) =>
  app.inject({ method: 'POST', url: '/api/dev-updates/sender/updates', headers: { authorization: `Bearer ${token}` }, payload: body });

async function ownerUpdate(ctx: Ctx, id: string): Promise<Json> {
  const r = await app.inject({ method: 'GET', url: `/api/dev-updates/updates/${id}`, headers: ctx.owner });
  expect(r.statusCode, r.body).toBe(200);
  return (r.json() as Json).data;
}

async function settle(ctx: Ctx): Promise<void> {
  await drainAgentJobs(ctx.agentId);
  await reconcileDevUpdates(20);
}

const adapter = mockAdapter as { wasAlreadyDone?: unknown };
const sentTexts = (spy: { mock: { calls: unknown[][] } }) => spy.mock.calls.map((call) => (call[1] as { text: string }).text);
const countRows = (ctx: Ctx) =>
  query(`SELECT 1 FROM dev_updates WHERE project_id IN (SELECT id FROM dev_update_projects WHERE agent_id = $1)`, [ctx.agentId]);

describe('part two of three times out before it is submitted', () => {
  it('retries that part, resumes from it, and publishes parts two and three only once each', async () => {
    const { ctx, token } = await setup();
    const update = ((await submit(token, facts({ parts }))).json() as Json).data.update;
    const real = mockAdapter.executeAction.bind(mockAdapter);
    let stopped = false;
    const send = vi.spyOn(mockAdapter, 'executeAction').mockImplementation(async (c, request) => {
      if (request.text === parts[1] && !stopped) {
        stopped = true;
        throw markBeforeSubmit(PipelineError.retryable('composer_typing_timeout', 'Typing stopped at 40 of 85 characters. Nothing was posted.'));
      }
      return real(c, request);
    });
    // The account is never asked about a part that never left the machine.
    let asked = 0;
    adapter.wasAlreadyDone = async () => {
      asked += 1;
      return { done: false, conclusive: false, remoteActionId: null, remoteActionUrl: null, detail: 'Could not tell.' };
    };
    try {
      await runDevUpdates(5);
      const { jobId } = await ownerUpdate(ctx, update.id);
      await drainAgentJobs(ctx.agentId);
      expect((await ownerUpdate(ctx, update.id)).status).toBe('DISPATCHED');
      expect(sentTexts(send)).toEqual([parts[0], parts[1]]);

      await makeDue(jobId);
      await settle(ctx);

      const done = await ownerUpdate(ctx, update.id);
      expect(done.status, done.reason).toBe('PUBLISHED');
      // Part one is not sent again: after the stop, only part two (again) and part three go out.
      expect(sentTexts(send)).toEqual([parts[0], parts[1], parts[1], parts[2]]);
      expect(asked).toBe(0);
      const executed = (await actions.listJobActions(jobId)).filter((a) => a.status === 'EXECUTED');
      expect(executed.map((a) => a.type)).toEqual(['POST', 'REPLY', 'REPLY']);
      expect(executed.map((a) => a.payload.text)).toEqual(parts);
    } finally {
      delete adapter.wasAlreadyDone;
    }
  });

  it('still holds a part that was submitted and could not be read back, and sends nothing after it', async () => {
    const { ctx, token } = await setup();
    const update = ((await submit(token, facts({ parts }))).json() as Json).data.update;
    const real = mockAdapter.executeAction.bind(mockAdapter);
    const send = vi.spyOn(mockAdapter, 'executeAction').mockImplementation(async (c, request) => {
      const result = await real(c, request);
      if (request.text !== parts[1]) return result;
      return {
        ...result,
        remoteActionId: null,
        remoteActionUrl: null,
        verification: { ...result.verification, detail: 'Reply submitted, but it was not visible on read-back.', evidence: { readBackConfirmed: false } },
      };
    });
    await runDevUpdates(5);
    const { jobId } = await ownerUpdate(ctx, update.id);
    await drainAgentJobs(ctx.agentId);
    await makeDue(jobId);
    await settle(ctx);
    expect(sentTexts(send)).toEqual([parts[0], parts[1]]);
    expect((await jobs.requireJob(jobId)).status).toBe('REVIEW_REQUIRED');
    const held = (await actions.listJobActions(jobId)).find((a) => a.payload.text === parts[1]);
    expect(held!.verification).toMatchObject({ postOutcome: 'AMBIGUOUS' });
  });
});

describe('resubmitting a thread that failed before it was sent', () => {
  /** Runs a thread to a final failure, the adapter failing `failing` permanently before its submit. */
  async function failedThread(ctx: Ctx, token: string, failing: string) {
    const update = ((await submit(token, facts({ parts }))).json() as Json).data.update;
    const real = mockAdapter.executeAction.bind(mockAdapter);
    vi.spyOn(mockAdapter, 'executeAction').mockImplementation(async (c, request) => {
      if (request.text === failing) {
        throw markBeforeSubmit(PipelineError.permanent('post_too_long_for_account', 'X would not let this account post this. Nothing was posted.'));
      }
      return real(c, request);
    });
    await runDevUpdates(5);
    await settle(ctx);
    expect((await ownerUpdate(ctx, update.id)).status).toBe('FAILED');
    vi.restoreAllMocks();
    return update;
  }

  it('is accepted, and publishes whole on a job of its own', async () => {
    const { ctx, token } = await setup();
    const failed = await failedThread(ctx, token, parts[0]!);
    const again = await submit(token, facts({ parts }));
    expect(again.statusCode, again.body).toBe(201);
    const fresh = (again.json() as Json).data.update as Json;
    expect(fresh.id).not.toBe(failed.id);

    // The failed one was handed over a moment ago, so its spacing is moved out of the way.
    await query(`UPDATE dev_updates SET dispatched_at = dispatched_at - interval '3 hours' WHERE id = $1`, [failed.id]);
    await runDevUpdates(5);
    await settle(ctx);
    const done = await ownerUpdate(ctx, fresh.id);
    expect(done.status, done.reason).toBe('PUBLISHED');
    expect(done.jobId).not.toBe((await ownerUpdate(ctx, failed.id)).jobId);
    expect(await query(`SELECT 1 FROM actions WHERE status = 'EXECUTED' AND job_id = $1`, [done.jobId])).toHaveLength(3);
  });

  it('is accepted in place of a single post that failed before it was sent, as on 2026-12-02', async () => {
    const { ctx, token } = await setup();
    const single = ((await submit(token, facts())).json() as Json).data.update;
    // An adapter that did not mark its error: the retry cannot be trusted to skip
    // the account check, so the update ends "unknown", as it did live.
    vi.spyOn(mockAdapter, 'executeAction').mockImplementation(async () => {
      throw PipelineError.retryable('composer_typing_timeout', 'Typing stopped at 2405 of 5409 characters after 70 seconds. Nothing was posted.');
    });
    await runDevUpdates(5);
    const { jobId } = await ownerUpdate(ctx, single.id);
    await drainAgentJobs(ctx.agentId);
    await makeDue(jobId);
    await settle(ctx);
    expect((await ownerUpdate(ctx, single.id)).status).toBe('FAILED');
    vi.restoreAllMocks();

    const again = await submit(token, facts({ parts }));
    expect(again.statusCode, again.body).toBe(201);
    expect(((again.json() as Json).data.update as Json).parts).toEqual(parts);
  });

  it('is refused when an earlier part is already public', async () => {
    const { ctx, token } = await setup();
    await failedThread(ctx, token, parts[1]!);
    const again = await submit(token, facts({ parts }));
    expect(again.statusCode, again.body).not.toBe(201);
    expect(await countRows(ctx)).toHaveLength(1);
  });
});
