import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { PipelineError } from '@xbam/shared';
import { accounts, actions, agents, jobs, observability, query } from '@xbam/database';
import { markBeforeSubmit, mockAdapter } from '@xbam/channels';
import { reconcileDevUpdates, runDevUpdates } from '@xbam/runtime';
import { buildServer } from '../../apps/api/src/server';
import { installHarness } from '../support/harness';
import { createFixture } from '../support/fixtures';
import { uniqueSuffix } from '../support/db';
import { drainAgentJobs, makeDue } from '../support/runner';

installHarness();

/**
 * A development update that fails before the adapter submits it.
 *
 * Seen live on 2026-12-02: a 5,409 character update stopped typing at 2,405
 * characters, the retry was treated as "may have reached the account", and the
 * update was failed for good although nothing had left the machine. These tests
 * pin both sides of the line the executor now draws: an attempt the adapter marks
 * as ended before its submit is retried and sends once, and every other
 * ambiguous case still asks the remote or stops, exactly as before.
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

async function setup(): Promise<Ctx> {
  const fixture = await createFixture();
  await agents.updateAgent(fixture.agentId, { state: 'ACTIVE' });
  const account = await accounts.createAccount({ ownerId: fixture.ownerId, channel: 'mock', handle: `pre_${uniqueSuffix()}` });
  await accounts.linkAgentAccount({ agentId: fixture.agentId, accountId: account.id, actionType: 'POST' });
  const r = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: fixture.ownerEmail, password: 'test-password-1234' } });
  return { agentId: fixture.agentId, accountId: account.id, owner: { authorization: `Bearer ${(r.json() as Json).data.token}` } };
}

async function createProject(ctx: Ctx): Promise<string> {
  const r = await app.inject({
    method: 'POST',
    url: '/api/dev-updates/projects',
    headers: ctx.owner,
    payload: {
      projectKey: 'ai17z',
      displayName: 'AI17Z',
      agentId: ctx.agentId,
      accountId: ctx.accountId,
      mode: 'AUTO',
      rehearse: false,
      minSpacingMinutes: 30,
    },
  });
  expect(r.statusCode, r.body).toBe(201);
  return (r.json() as Json).data.senderToken;
}

const RELEASE_KEY = 'v1.0.0-beta.101';
const facts = (overrides: Json = {}): Json => ({
  projectKey: 'ai17z',
  kind: 'RELEASE',
  title: 'Beta 1.01 is out with long posts',
  summary: 'The release publishes long posts and a faster install.',
  why: 'Longer updates no longer have to be split into threads.',
  evidence: [{ type: 'RELEASE', ref: RELEASE_KEY, detail: 'Beta 1.01' }],
  disclosure: 'PUBLIC',
  ...overrides,
});

async function submit(token: string, body: Json) {
  return app.inject({ method: 'POST', url: '/api/dev-updates/sender/updates', headers: { authorization: `Bearer ${token}` }, payload: body });
}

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

describe('an attempt that ended before the submit', () => {
  it('is retried without asking the remote, and posts exactly once', async () => {
    const ctx = await setup();
    const token = await createProject(ctx);
    const created = await submit(token, facts());
    expect(created.statusCode, created.body).toBe(201);
    const update = (created.json() as Json).data.update;

    const real = mockAdapter.executeAction.bind(mockAdapter);
    let calls = 0;
    const spy = vi.spyOn(mockAdapter, 'executeAction').mockImplementation(async (c, request) => {
      calls += 1;
      if (calls === 1) {
        throw markBeforeSubmit(PipelineError.retryable('composer_typing_timeout', 'Typing stopped at 2405 of 5409 characters. Nothing was posted.'));
      }
      return real(c, request);
    });
    // Asking the remote at all would be the old behaviour, and it would fail here.
    let asked = 0;
    adapter.wasAlreadyDone = async () => {
      asked += 1;
      return { done: false, conclusive: false, remoteActionId: null, remoteActionUrl: null, detail: 'Could not tell.' };
    };
    try {
      await runDevUpdates(5);
      const { jobId } = await ownerUpdate(ctx, update.id);
      await drainAgentJobs(ctx.agentId);
      const [afterFirst] = await actions.listJobActions(jobId);
      expect(afterFirst).toMatchObject({ status: 'FAILED', errorClass: 'RETRYABLE' });
      expect(afterFirst!.verification).toMatchObject({ postOutcome: 'NOT_SENT' });

      await makeDue(jobId);
      await settle(ctx);

      const done = await ownerUpdate(ctx, update.id);
      expect(done.status).toBe('PUBLISHED');
      expect(asked, 'a post that never left the machine has nothing on the account to look for').toBe(0);
      expect(spy).toHaveBeenCalledTimes(2);
      const all = await actions.listJobActions(jobId);
      expect(all).toHaveLength(1);
      expect(all.filter((a) => a.status === 'EXECUTED')).toHaveLength(1);
      // The marker does not survive the attempt that proved it wrong.
      expect(all[0]!.verification).not.toMatchObject({ postOutcome: 'NOT_SENT' });
    } finally {
      delete adapter.wasAlreadyDone;
    }
  });

  it('does not let the marker outlive a later attempt that was not marked', async () => {
    const ctx = await setup();
    const token = await createProject(ctx);
    const update = ((await submit(token, facts())).json() as Json).data.update;
    let calls = 0;
    vi.spyOn(mockAdapter, 'executeAction').mockImplementation(async () => {
      calls += 1;
      // The first attempt stops before its submit. The second reaches it, and its
      // failure is unmarked: from the submit on, nothing can say it did not go out.
      if (calls === 1) throw markBeforeSubmit(PipelineError.retryable('composer_empty', 'The composer was still empty.'));
      throw PipelineError.retryable('network_blip', 'The channel did not answer in time.');
    });
    adapter.wasAlreadyDone = async () => ({ done: false, conclusive: false, remoteActionId: null, remoteActionUrl: null, detail: 'Could not tell.' });
    try {
      await runDevUpdates(5);
      const { jobId } = await ownerUpdate(ctx, update.id);
      await drainAgentJobs(ctx.agentId);
      await makeDue(jobId);
      await drainAgentJobs(ctx.agentId);
      // The second attempt failed unmarked, so the marker is gone and a third
      // attempt has to ask the remote, which cannot say, so it stops.
      const [after] = await actions.listJobActions(jobId);
      expect(after!.verification ?? {}).not.toMatchObject({ postOutcome: 'NOT_SENT' });
      await makeDue(jobId);
      await settle(ctx);
      expect(calls, 'the third attempt must not send').toBe(2);
      expect((await ownerUpdate(ctx, update.id)).status).toBe('FAILED');
    } finally {
      delete adapter.wasAlreadyDone;
    }
  });
});

describe('an attempt that was not marked as ended before the submit', () => {
  it('still goes to the remote check and is never sent again when that cannot say', async () => {
    const ctx = await setup();
    const token = await createProject(ctx);
    const update = ((await submit(token, facts())).json() as Json).data.update;
    let calls = 0;
    vi.spyOn(mockAdapter, 'executeAction').mockImplementation(async () => {
      calls += 1;
      // The same words as the marked error, unmarked: the executor must not trust a reason it was not told.
      throw PipelineError.retryable('composer_typing_timeout', 'Typing stopped at 2405 of 5409 characters.');
    });
    await runDevUpdates(5);
    const { jobId } = await ownerUpdate(ctx, update.id);
    await drainAgentJobs(ctx.agentId);
    await makeDue(jobId);
    await settle(ctx);

    const done = await ownerUpdate(ctx, update.id);
    expect(done.status).toBe('FAILED');
    expect(done.reason).toMatch(/may or may not have reached/);
    expect(calls).toBe(1);
  });

  it('is never retried past a submit that could not be read back', async () => {
    const ctx = await setup();
    const token = await createProject(ctx);
    const update = ((await submit(token, facts())).json() as Json).data.update;
    const real = mockAdapter.executeAction.bind(mockAdapter);
    const spy = vi.spyOn(mockAdapter, 'executeAction').mockImplementation(async (c, request) => {
      const result = await real(c, request);
      return {
        ...result,
        remoteActionId: null,
        remoteActionUrl: null,
        verification: { ...result.verification, detail: 'Post submitted, but it was not visible on the profile on read-back.', evidence: { readBackConfirmed: false } },
      };
    });
    await runDevUpdates(5);
    const { jobId } = await ownerUpdate(ctx, update.id);
    await drainAgentJobs(ctx.agentId);
    const [action] = await actions.listJobActions(jobId);
    expect(action!.verification).toMatchObject({ postOutcome: 'AMBIGUOUS' });
    await makeDue(jobId);
    await settle(ctx);
    expect(spy).toHaveBeenCalledTimes(1);
    expect((await jobs.requireJob(jobId)).status).toBe('REVIEW_REQUIRED');
  });

  it('keeps an ambiguous earlier attempt ambiguous when a later one stops before its submit', async () => {
    const ctx = await setup();
    const token = await createProject(ctx);
    const update = ((await submit(token, facts())).json() as Json).data.update;
    await runDevUpdates(5);
    const { jobId } = await ownerUpdate(ctx, update.id);
    const job = await jobs.requireJob(jobId);
    // An action an earlier attempt submitted and could not confirm, then failed.
    const claim = await actions.claimAction({
      jobId,
      agentId: ctx.agentId,
      accountId: ctx.accountId,
      channel: 'mock',
      type: 'POST',
      dryRun: false,
      idempotencyKey: job.idempotencyKey,
      payload: { text: 'earlier text', targetRef: null },
      targetRef: null,
    });
    expect(claim.outcome).toBe('CLAIMED');
    await actions.completeAction(claim.action.id, { status: 'FAILED', errorClass: 'REVIEW_REQUIRED', lastError: 'unconfirmed', verification: { postOutcome: 'AMBIGUOUS' } });

    let calls = 0;
    vi.spyOn(mockAdapter, 'executeAction').mockImplementation(async () => {
      calls += 1;
      throw markBeforeSubmit(PipelineError.retryable('composer_empty', 'The composer was still empty.'));
    });
    // The remote proves the earlier one absent, so a second attempt is allowed.
    adapter.wasAlreadyDone = async () => ({ done: false, conclusive: true, remoteActionId: null, remoteActionUrl: null, detail: 'Not on the account.' });
    try {
      await makeDue(jobId);
      await drainAgentJobs(ctx.agentId);
      expect(calls).toBe(1);
      const [after] = await actions.listJobActions(jobId);
      expect(after!.verification).toMatchObject({ postOutcome: 'AMBIGUOUS' });
    } finally {
      delete adapter.wasAlreadyDone;
    }
  });
});

describe('resubmitting a failed update', () => {
  /** Runs one update to a final failure. `marked` is the adapter saying it stopped before its submit. */
  async function failedFor(ctx: Ctx, token: string, error: () => PipelineError) {
    const update = ((await submit(token, facts())).json() as Json).data.update;
    vi.spyOn(mockAdapter, 'executeAction').mockImplementation(async () => {
      throw error();
    });
    await runDevUpdates(5);
    const { jobId } = await ownerUpdate(ctx, update.id);
    await drainAgentJobs(ctx.agentId);
    await makeDue(jobId);
    await settle(ctx);
    expect((await ownerUpdate(ctx, update.id)).status).toBe('FAILED');
    vi.restoreAllMocks();
    return { update, jobId };
  }

  const countRows = (ctx: Ctx) =>
    query(`SELECT 1 FROM dev_updates WHERE project_id IN (SELECT id FROM dev_update_projects WHERE agent_id = $1)`, [ctx.agentId]);

  it('is allowed when the failed one provably never reached the account, whatever matched it', async () => {
    const ctx = await setup();
    const token = await createProject(ctx);
    const { update, jobId } = await failedFor(ctx, token, () =>
      markBeforeSubmit(PipelineError.permanent('post_too_long_for_network', 'X would not let this account post 5409 characters. Nothing was posted.')),
    );
    const [failedAction] = await actions.listJobActions(jobId);
    expect(failedAction!.verification).toMatchObject({ postOutcome: 'NOT_SENT' });

    // Same title, same post, same cited release and a request id: the duplicate rules all matched it.
    const again = await submit(token, facts({ clientRequestId: 'send-0001' }));
    expect(again.statusCode, again.body).toBe(201);
    const fresh = (again.json() as Json).data.update;
    expect(fresh.id).not.toBe(update.id);
    // The failed one is kept, still FAILED, and says it was set aside.
    const old = await ownerUpdate(ctx, update.id);
    expect(old.status).toBe('FAILED');
    expect(JSON.stringify(old.history)).toMatch(/Set aside because the sender submitted it again/);

    // And the new one posts once, on a job of its own. The failed one was handed
    // over a moment ago, so its spacing is moved out of the way first.
    await query(`UPDATE dev_updates SET dispatched_at = dispatched_at - interval '3 hours' WHERE id = $1`, [update.id]);
    await runDevUpdates(5);
    await settle(ctx);
    const published = await ownerUpdate(ctx, fresh.id);
    expect(published.status).toBe('PUBLISHED');
    expect(published.jobId).not.toBe(jobId);
    expect(await query(`SELECT 1 FROM actions WHERE status = 'EXECUTED' AND job_id = $1`, [published.jobId])).toHaveLength(1);
    expect(await query(`SELECT 1 FROM actions WHERE status = 'EXECUTED' AND job_id = $1`, [jobId])).toHaveLength(0);

    // Sending it a third time is a duplicate of the published one.
    const third = await submit(token, facts());
    expect(third.statusCode, third.body).not.toBe(201);
    expect(await countRows(ctx)).toHaveLength(2);
  });

  it('is allowed for the 2026-12-02 failure, which left no marker, from what its trace shows', async () => {
    const ctx = await setup();
    const token = await createProject(ctx);
    // An adapter that does not mark its errors: the retry cannot be trusted to
    // skip the remote check, so this ends as it did live, "may or may not have reached".
    const { update, jobId } = await failedFor(ctx, token, () =>
      PipelineError.retryable('composer_typing_timeout', 'Typing stopped at 2405 of 5409 characters after 70 seconds. Nothing was posted.'),
    );
    const [action] = await actions.listJobActions(jobId);
    expect(action!.verification ?? {}).not.toHaveProperty('postOutcome');
    const trace = await observability.listTrace(jobId);
    expect(trace.filter((t) => t.type === 'ACTION_STARTED')).toHaveLength(1);

    const again = await submit(token, facts());
    expect(again.statusCode, again.body).toBe(201);
    expect(((again.json() as Json).data.update as Json).id).not.toBe(update.id);
  });

  it('is refused when the failed one may have reached the account', async () => {
    const ctx = await setup();
    const token = await createProject(ctx);
    await failedFor(ctx, token, () => PipelineError.retryable('network_blip', 'The channel did not answer in time.'));
    const again = await submit(token, facts());
    expect(again.statusCode, again.body).not.toBe(201);
    expect(await countRows(ctx)).toHaveLength(1);
  });

  it('is refused for a published update', async () => {
    const ctx = await setup();
    const token = await createProject(ctx);
    const update = ((await submit(token, facts())).json() as Json).data.update;
    await runDevUpdates(5);
    await settle(ctx);
    expect((await ownerUpdate(ctx, update.id)).status).toBe('PUBLISHED');

    const again = await submit(token, facts());
    expect(again.statusCode, again.body).not.toBe(201);
    expect(await countRows(ctx)).toHaveLength(1);
  });
});
