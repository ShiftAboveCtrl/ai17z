import { useState } from 'react';
import { getNetworkProfile, isBrowserNetwork } from '@xbam/shared/contracts';
import { Link } from 'react-router-dom';
import { ApiError, post } from '@app/lib/api';
import { linkAccount } from '@app/lib/setup';
import { BlueskyConnect } from '@app/components/BlueskyConnect';
import { useResource } from '@app/lib/hooks';
import type { AccountRow, AgentAccountRow } from '@app/lib/types';
import { humanStatus, toneFor } from '@app/lib/format';
import { EmptyState, Field, Modal, Spinner, StatusDot } from '@app/components/ui';
import { SessionPanel } from '@app/components/SessionPanel';
import { CapabilitiesPanel } from '@app/components/CapabilitiesPanel';
import { StudioRiskWatchesPanel } from '@app/components/StudioRiskWatchesPanel';
import { StudioCoinAlertsPanel } from '@app/components/StudioCoinAlertsPanel';
import { IndexedRow, Section } from './Section';

export function AccountsSection({
  index,
  agentId,
  accounts,
  onChanged,
  compact,
}: {
  index: number;
  agentId: string;
  accounts: AgentAccountRow[];
  onChanged: () => void;
  compact?: boolean;
}) {
  const [openAccountId, setOpenAccountId] = useState<string | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [channel, setChannel] = useState<'mock' | 'x' | 'threads' | 'bluesky'>('mock');
  const [handle, setHandle] = useState('');
  const [adding, setAdding] = useState(false);

  const all = useResource<{ items: AccountRow[] }>('/api/accounts');
  const open_ = accounts.find((a) => a.accountId === openAccountId) ?? null;

  const attach = async () => {
    setConnecting(true);
    setError(null);
    try {
      const existing = all.data?.items.find(
        (a) => a.channel === channel && a.handle.toLowerCase() === handle.trim().toLowerCase(),
      );
      const account =
        existing ?? (await post<{ id: string }>('/api/accounts', { channel, handle: handle.trim(), displayName: handle.trim() }));
      await linkAccount(agentId, account.id);
      setAdding(false);
      setHandle('');
      all.reload();
      onChanged();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'The account could not be connected.');
    } finally {
      setConnecting(false);
    }
  };

  /** A Bluesky account is proved and saved by its form; what is left is attaching it. */
  const attachBluesky = async (account: AccountRow) => {
    setError(null);
    try {
      await linkAccount(agentId, account.id);
      setAdding(false);
      all.reload();
      onChanged();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'The account was saved but could not be attached to this agent.');
    }
  };

  return (
    <Section
      compact={compact}
      id="accounts"
      index={index}
      eyebrow="Accounts"
      heading="Where it speaks."
      lede="Accounts are separate from agents, so an account can move between agents and one agent can drive several."
      explain={
        <>
          <p><strong>The social account the agent reads and replies from.</strong> On X you sign in yourself, in a real browser window that opens on your screen. On Bluesky you give it an app password, which AI17Z checks and stores sealed.</p>
          <p>AI17Z never answers a security check. If X asks for a code or a CAPTCHA, the window is left open and waiting for you. If Bluesky asks for an emailed code, link the account with an app password instead.</p>
          <p>Without one connected, the agent has nothing to read and nothing to answer.</p>
        </>
      }
    >
      {accounts.length === 0 ? (
        <EmptyState
          title="No accounts connected."
          detail="Attach a mock account to exercise the pipeline locally, or an X or Bluesky account to act for real."
          action={
            <button type="button" className="btn-ghost" onClick={() => setAdding(true)}>
              Connect an account
            </button>
          }
        />
      ) : (
        <div className="border-b border-ink-line">
          {accounts.map((account, i) => (
            <IndexedRow
              key={account.accountId}
              index={i + 1}
              label={account.channel}
              title={`@${account.handle}`}
              meta={`Replies to ${account.triggerEventTypes.join(', ').toLowerCase()}`}
              status={<StatusDot state={toneFor(account.status)} label={humanStatus(account.status)} />}
              onClick={() => setOpenAccountId(account.accountId)}
            />
          ))}
        </div>
      )}

      <div className="mt-5 flex flex-wrap gap-3">
        <button type="button" className="btn-ghost" onClick={() => setAdding(true)}>
          Connect another account
        </button>
        <Link to="/settings" className="btn-quiet">
          Manage all accounts
        </Link>
      </div>

      <Modal open={adding} onClose={() => setAdding(false)} title="Connect an account">
        <div className="space-y-5">
          <Field label="Channel">
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
              {(['mock', 'x', 'threads', 'bluesky'] as const).map((option) => (
                <button
                  key={option}
                  type="button"
                  onClick={() => {
                    setChannel(option);
                    setError(null);
                  }}
                  className={`rounded-lg border px-3 py-3 text-sm transition-colors ${channel === option ? 'border-signal-calm/60 bg-signal-calm/[0.07] text-bone' : 'border-ink-line text-bone-dim hover:border-bone-faint'}`}
                >
                  {option === 'mock' ? 'Mock (local)' : (getNetworkProfile(option)?.displayName ?? option)}
                </button>
              ))}
            </div>
          </Field>
          {channel === 'bluesky' ? (
            <>
              <BlueskyConnect onConnected={attachBluesky} submitLabel="Connect Bluesky" />
              {error && <p role="alert" className="break-words text-sm text-signal-fail">{error}</p>}
            </>
          ) : (
            <>
              <Field label="Handle" htmlFor="newHandle" hint={isBrowserNetwork(channel) ? `The ${getNetworkProfile(channel)?.displayName} username, without the @.` : 'Any label.'}>
                <input id="newHandle" className="field" value={handle} onChange={(e) => setHandle(e.target.value)} placeholder={isBrowserNetwork(channel) ? 'your_handle' : 'local'} />
              </Field>
              {error && <p className="text-sm text-signal-fail">{error}</p>}
              <button type="button" className="btn-primary w-full" onClick={() => void attach()} disabled={connecting || !handle.trim()}>
                {connecting && <Spinner />}
                Connect
              </button>
            </>
          )}
        </div>
      </Modal>

      <Modal open={Boolean(openAccountId)} onClose={() => setOpenAccountId(null)} title="Session" wide>
        {open_ && (
          <div className="space-y-7">
            <SessionPanel accountId={open_.accountId} onChanged={onChanged} />
            <CapabilitiesPanel
              agentId={agentId}
              accountId={open_.accountId}
              handle={open_.handle}
              actionType={open_.actionType}
            />
            <StudioRiskWatchesPanel agentId={agentId} accountId={open_.accountId} />
            <StudioCoinAlertsPanel agentId={agentId} accountId={open_.accountId} />
          </div>
        )}
      </Modal>
    </Section>
  );
}
