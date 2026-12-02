import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { accounts as accountsRepo, capabilities as capabilitiesRepo, radar as radarRepo } from '@xbam/database';
import { buildServer } from '../../apps/api/src/server';
import { installHarness } from '../support/harness';
import { createFixture } from '../support/fixtures';
import { uniqueSuffix } from '../support/db';
import { startPreflight } from '@xbam/runtime';

installHarness();

/**
 * A Threads account, linked the way an owner links one: through the API.
 *
 * Nothing here opens a browser. Linking an account records intent and rows; the
 * worker is the only thing that opens a window, and no worker runs in this
 * suite. What this holds is the part that is easy to get wrong without any
 * browser at all: what an account on a channel that cannot reply is granted.
 */

let app: FastifyInstance;
beforeAll(async () => {
  app = await buildServer();
  await app.ready();
});
afterAll(async () => {
  await app?.close();
});

async function signIn(email: string): Promise<{ authorization: string }> {
  const r = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password: 'test-password-1234' } });
  return { authorization: `Bearer ${(r.json() as { data: { token: string } }).data.token}` };
}

interface Linked {
  items: { accountId: string; actionType: string; triggerEventTypes: string[] }[];
}

async function connect(auth: { authorization: string }, channel: string) {
  const handle = `${channel}_${uniqueSuffix()}`.toLowerCase();
  const response = await app.inject({ method: 'POST', url: '/api/accounts', headers: auth, payload: { channel, handle } });
  expect(response.statusCode, response.body).toBe(200);
  return (response.json() as { data: { id: string; channel: string; handle: string; capabilities: string[] } }).data;
}

async function link(auth: { authorization: string }, agentId: string, accountId: string, extra: object = {}) {
  const response = await app.inject({
    method: 'POST',
    url: `/api/agents/${agentId}/accounts`,
    headers: auth,
    payload: { accountId, ...extra },
  });
  expect(response.statusCode, response.body).toBe(200);
  return (response.json() as { data: Linked }).data;
}

describe('connecting a Threads account', () => {
  it('lists Threads among the channels, as one that needs a browser', async () => {
    const fixture = await createFixture();
    const auth = await signIn(fixture.ownerEmail);
    const response = await app.inject({ method: 'GET', url: '/api/channels', headers: auth });
    const items = (response.json() as { data: { items: { id: string; displayName: string; capabilities: string[]; requiresBrowser: boolean }[] } }).data.items;
    expect(items.find((item) => item.id === 'threads')).toEqual({
      id: 'threads',
      displayName: 'Threads',
      capabilities: ['POST'],
      requiresBrowser: true,
    });
  });

  it('creates the account with the adapter\'s capabilities and a browser session of its own', async () => {
    const fixture = await createFixture();
    const auth = await signIn(fixture.ownerEmail);
    const account = await connect(auth, 'threads');

    expect(account.channel).toBe('threads');
    expect(account.capabilities).toEqual(['POST']);

    const session = await accountsRepo.getBrowserSession(account.id);
    expect(session).toMatchObject({ engine: 'GOOGLE_CHROME', mode: 'MANAGED' });
    // The API cannot know where a profile lives. The worker answers that.
    expect(session?.profileDir).toBeNull();
  });

  it('is not connected until somebody has signed in, and says so', async () => {
    const fixture = await createFixture();
    const auth = await signIn(fixture.ownerEmail);
    const account = await connect(auth, 'threads');
    const row = await accountsRepo.getAccount(account.id);
    expect(row?.status).not.toBe('CONNECTED');
  });

  it('starts with no radar sources, because there is nothing it can read yet', async () => {
    const fixture = await createFixture();
    const auth = await signIn(fixture.ownerEmail);
    const account = await connect(auth, 'threads');
    expect(await radarRepo.listSources(account.id)).toEqual([]);
  });

  it('gives X the four it has always had, so the difference is Threads\'s and not a regression', async () => {
    const fixture = await createFixture();
    const auth = await signIn(fixture.ownerEmail);
    const account = await connect(auth, 'x');
    expect((await radarRepo.listSources(account.id)).map((source) => source.kind).sort()).toEqual([
      'mention_search',
      'notifications',
      'own_threads',
      'reply_search',
    ]);
  });
});

describe('linking an agent to a Threads account', () => {
  it('grants what a Threads account can do, and not a reply it can never send', async () => {
    const fixture = await createFixture();
    const auth = await signIn(fixture.ownerEmail);
    const account = await connect(auth, 'threads');

    const linked = await link(auth, fixture.agentId, account.id);

    expect(linked.items.find((item) => item.accountId === account.id)?.actionType).toBe('POST');
    const grants = await capabilitiesRepo.grantsFor(fixture.agentId, account.id);
    expect([...grants].sort()).toEqual(['GENERATE', 'POST', 'READ']);
    expect(grants.has('REPLY')).toBe(false);
  });

  it('still honours a choice somebody makes, so nothing is taken away from an owner', async () => {
    const fixture = await createFixture();
    const auth = await signIn(fixture.ownerEmail);
    const account = await connect(auth, 'threads');

    const linked = await link(auth, fixture.agentId, account.id, { actionType: 'REPLY' });

    expect(linked.items.find((item) => item.accountId === account.id)?.actionType).toBe('REPLY');
    expect((await capabilitiesRepo.grantsFor(fixture.agentId, account.id)).has('REPLY')).toBe(true);
  });

  it('keeps linking an agent to X as an agent that replies', async () => {
    const fixture = await createFixture();
    const auth = await signIn(fixture.ownerEmail);
    const account = await connect(auth, 'x');

    const linked = await link(auth, fixture.agentId, account.id);

    expect(linked.items.find((item) => item.accountId === account.id)?.actionType).toBe('REPLY');
    expect([...(await capabilitiesRepo.grantsFor(fixture.agentId, account.id))].sort()).toEqual(['GENERATE', 'READ', 'REPLY']);
  });

  it('keeps linking an agent to the mock channel as an agent that replies', async () => {
    const fixture = await createFixture();
    const auth = await signIn(fixture.ownerEmail);
    const account = await connect(auth, 'mock');

    const linked = await link(auth, fixture.agentId, account.id);

    expect(linked.items.find((item) => item.accountId === account.id)?.actionType).toBe('REPLY');
  });
});

describe('starting an agent on a Threads account', () => {
  const capabilityBlockers = async (agentId: string) =>
    (await startPreflight(agentId)).filter((blocker) => blocker.where === 'capabilities');

  it('is not blocked for lack of a permission to reply, on the default grants', async () => {
    const fixture = await createFixture();
    const auth = await signIn(fixture.ownerEmail);
    const account = await connect(auth, 'threads');
    await accountsRepo.updateAccount(account.id, { status: 'CONNECTED' });
    await link(auth, fixture.agentId, account.id);

    expect([...(await capabilitiesRepo.grantsFor(fixture.agentId, account.id))].sort()).toEqual(['GENERATE', 'POST', 'READ']);
    expect(await capabilityBlockers(fixture.agentId)).toEqual([]);
  });

  it('is blocked, in words about posting, when the permission to post is taken away', async () => {
    const fixture = await createFixture();
    const auth = await signIn(fixture.ownerEmail);
    const account = await connect(auth, 'threads');
    await accountsRepo.updateAccount(account.id, { status: 'CONNECTED' });
    await link(auth, fixture.agentId, account.id);
    await capabilitiesRepo.setGrants(fixture.agentId, account.id, ['READ', 'GENERATE'], null);

    const blockers = await capabilityBlockers(fixture.agentId);
    expect(blockers).toHaveLength(1);
    expect(blockers[0]!.what).toBe(`This agent is not permitted to post through @${account.handle}.`);
    expect(blockers[0]!.fix).toBe('Grant it the post capability on the account.');
    expect(blockers[0]!.what).not.toMatch(/reply/);
  });

  it('still asks X for the permission to reply, and only that', async () => {
    const fixture = await createFixture();
    const auth = await signIn(fixture.ownerEmail);
    const account = await connect(auth, 'x');
    await accountsRepo.updateAccount(account.id, { status: 'CONNECTED' });
    await link(auth, fixture.agentId, account.id);

    expect(await capabilityBlockers(fixture.agentId)).toEqual([]);

    await capabilitiesRepo.setGrants(fixture.agentId, account.id, ['READ', 'GENERATE', 'POST'], null);
    const blockers = await capabilityBlockers(fixture.agentId);
    expect(blockers).toHaveLength(1);
    expect(blockers[0]!.what).toBe(`This agent is not permitted to reply through @${account.handle}.`);
    expect(blockers[0]!.fix).toBe('Grant it the reply capability on the account.');
  });
});
