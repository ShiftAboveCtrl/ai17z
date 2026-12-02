import { afterEach, describe, expect, it, vi } from 'vitest';
import { accounts, actions, agents, content, jobs, providers, query } from '@xbam/database';
import { mockAdapter, type ActionRequest } from '@xbam/channels';
import { originatePost } from '@xbam/runtime';
import { installHarness } from '../support/harness';
import { createFixture, seedCatalogue } from '../support/fixtures';
import { drainJobs } from '../support/runner';
import { uniqueSuffix } from '../support/db';

installHarness();

afterEach(() => {
  vi.restoreAllMocks();
});

/**
 * What an adapter writes down about an attempt, kept with it and handed back.
 *
 * A network whose read-back cannot otherwise tell this attempt's post from an
 * older one with the same words records what the account looked like first.
 * That has to survive a worker that dies, which means it lives in the action
 * row, and the recovery has to be given it. The runtime knows nothing of what is
 * in it. Every account here is `mock`, which runs the real executor and stops at
 * the adapter.
 */

const TEXT = 'The weekly field report from the workshop, and the latest results on the blue glaze.';
const NOTE = { kind: 'test.note', codes: ['a1', 'b2'] };

async function poster() {
  await seedCatalogue();
  const fixture = await createFixture();
  await agents.updateAgent(fixture.agentId, { state: 'ACTIVE' });
  await providers.setModelConfig({
    agentId: fixture.agentId,
    role: 'primary',
    providerCredentialId: fixture.providerId,
    model: `mock-fixed:${TEXT}`,
    parameters: {},
  });
  const account = await accounts.createAccount({ ownerId: fixture.ownerId, channel: 'mock', handle: `poster_${uniqueSuffix()}`, displayName: 'Poster' });
  await accounts.linkAgentAccount({ agentId: fixture.agentId, accountId: account.id, triggerEventTypes: ['MENTION'], actionType: 'POST', enabled: true });
  await content.addIdea({ agentId: fixture.agentId, summary: 'Glaze results.', score: 90, source: 'deliberation' });
  return { fixture, accountId: account.id };
}

describe('an attempt note', () => {
  it('is stored with the action before the adapter does anything it cannot take back', async () => {
    const { fixture, accountId } = await poster();
    const real = mockAdapter.executeAction.bind(mockAdapter);
    let storedBeforeSending: unknown = 'never asked';
    vi.spyOn(mockAdapter, 'executeAction').mockImplementation(async (ctx, request: ActionRequest) => {
      await request.recordAttempt!(NOTE);
      const [row] = await query<{ payload: { attemptNote?: unknown; text?: string } }>(`SELECT payload FROM actions WHERE job_id = (SELECT id FROM jobs WHERE agent_id = $1 ORDER BY created_at DESC LIMIT 1)`, [fixture.agentId]);
      storedBeforeSending = row?.payload.attemptNote;
      const result = await real(ctx, request);
      return { ...result, remoteActionId: null, remoteActionUrl: null, verification: { ...result.verification, evidence: { readBackConfirmed: false } } };
    });

    const started = await originatePost({ agentId: fixture.agentId, accountId });
    await drainJobs();

    expect(storedBeforeSending).toEqual(NOTE);
    const [action] = await actions.listJobActions(started.jobId!);
    expect(action!.payload).toMatchObject({ text: TEXT, attemptNote: NOTE });
  });

  it('is handed back to the adapter when a dead worker\'s post is recovered', async () => {
    const { fixture, accountId } = await poster();
    const seen: unknown[] = [];
    const adapter = mockAdapter as { wasAlreadyDone?: unknown };
    adapter.wasAlreadyDone = async (_ctx: unknown, request: ActionRequest) => {
      seen.push(request.attemptNote);
      return { done: false, remoteActionId: null, remoteActionUrl: null, detail: 'Cannot tell.', conclusive: false };
    };
    const send = vi.spyOn(mockAdapter, 'executeAction');
    try {
      const started = await originatePost({ agentId: fixture.agentId, accountId });
      const jobId = started.jobId!;
      const job = await jobs.requireJob(jobId);
      // What the dead worker left behind: claimed, noted, never closed.
      await actions.claimAction({
        jobId,
        agentId: fixture.agentId,
        accountId,
        channel: 'mock',
        type: 'POST',
        dryRun: false,
        idempotencyKey: job.idempotencyKey,
        payload: { text: TEXT, targetRef: null, attemptNote: NOTE },
        targetRef: null,
      });
      await query('ALTER TABLE actions DISABLE TRIGGER actions_set_updated_at');
      await query(`UPDATE actions SET updated_at = now() - interval '2 hours' WHERE job_id = $1`, [jobId]);
      await query('ALTER TABLE actions ENABLE TRIGGER actions_set_updated_at');
      await drainJobs();

      expect(seen).toEqual([NOTE]);
      // Cannot tell is held for the owner, and nothing is sent again.
      expect((await jobs.requireJob(jobId)).status).toBe('REVIEW_REQUIRED');
      expect(send).not.toHaveBeenCalled();
    } finally {
      delete adapter.wasAlreadyDone;
    }
  });

  it('is absent, not an empty object, when the attempt never wrote one', async () => {
    const { fixture, accountId } = await poster();
    const seen: unknown[] = [];
    const adapter = mockAdapter as { wasAlreadyDone?: unknown };
    adapter.wasAlreadyDone = async (_ctx: unknown, request: ActionRequest) => {
      seen.push(request.attemptNote);
      return { done: false, remoteActionId: null, remoteActionUrl: null, detail: 'Cannot tell.', conclusive: false };
    };
    try {
      const started = await originatePost({ agentId: fixture.agentId, accountId });
      const jobId = started.jobId!;
      const job = await jobs.requireJob(jobId);
      await actions.claimAction({
        jobId,
        agentId: fixture.agentId,
        accountId,
        channel: 'mock',
        type: 'POST',
        dryRun: false,
        idempotencyKey: job.idempotencyKey,
        payload: { text: TEXT, targetRef: null },
        targetRef: null,
      });
      await query('ALTER TABLE actions DISABLE TRIGGER actions_set_updated_at');
      await query(`UPDATE actions SET updated_at = now() - interval '2 hours' WHERE job_id = $1`, [jobId]);
      await query('ALTER TABLE actions ENABLE TRIGGER actions_set_updated_at');
      await drainJobs();
      expect(seen).toEqual([null]);
    } finally {
      delete adapter.wasAlreadyDone;
    }
  });
});
