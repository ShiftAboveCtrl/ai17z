import { EvidenceCardControl } from '../components/EvidenceCardControl';
import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { ArrowLeft, ArrowRight, Check, Sparkles } from 'lucide-react';
import { EASY_SETUP_PROVIDERS, EASY_STYLE_PRESETS, PROVIDER_CATALOGUE, getNetworkProfile, providerLabel } from '@xbam/shared/contracts';
import type { Blocker, PreflightResult } from '@xbam/shared/contracts';
import type { EasySetup as EasySetupType, EasyAudience, EasyStylePreset } from '@xbam/shared/contracts';
import { ApiError, post, put } from '@app/lib/api';
import { connectAccount, createAgent, linkAccount, saveModel, startAgent } from '@app/lib/setup';
import { BlueskyConnect } from '@app/components/BlueskyConnect';
import { usePolling, useResource } from '@app/lib/hooks';
import type { AccountRow, ProviderCredential } from '@app/lib/types';
import { AgentGlyph } from '@app/components/AgentGlyph';
import { AnimatedText, FadeIn } from '@app/components/motion';
import { SignInProgress } from '@app/components/SignInProgress';
import { ChoiceGroup, ChoiceOption, ErrorPanel, Field, Modal, Spinner, StatusDot, Toggle } from '@app/components/ui';
import { Blockers } from '@app/components/Blockers';
import { VoiceInstallPanel } from '@app/components/VoiceInstallPanel';
import { ModelChooser } from '@app/components/ModelChooser';
import { CharacterBuilder, CompletenessBar, type CharacterDraft } from '@app/components/CharacterBuilder';

/**
 * Making one agent, in the fewest decisions that still produce a real one.
 *
 * The old flow asked eight screens of configuration before anything existed.
 * This asks who the agent is, which account it speaks through, which model is
 * behind it, who it answers, and whether it posts — and every answer writes to
 * the same versioned persona and policy the advanced screens edit. Nothing here
 * is a simplified copy of the runtime; it is a smaller vocabulary over it.
 *
 * The agent record is created after the first step rather than at the end,
 * because connecting an X account needs something to connect it to, and because
 * a wizard that loses everything if you close it is a wizard people distrust.
 */

// Connect AI sits before Character deliberately. Describing a character is the
// step that can hand the questions to the agent's own model and let it fill
// them in, and there is no model to ask until this step is done.
const STEPS = ['Agent', 'Account', 'Connect AI', 'Character', 'Replies', 'Posts', 'Operation', 'Review'] as const;




const AUDIENCE_OPTIONS: { value: EasyAudience; label: string; detail: string }[] = [
  { value: 'EVERYONE', label: 'Everyone', detail: 'Anything that mentions or replies to it gets an answer.' },
  {
    value: 'EXCEPT_SPAM',
    label: 'Everyone except spam and noise',
    detail: 'The usual choice. Skips mass tags and posts not really addressed to anybody.',
  },
  { value: 'VERIFIED_ONLY', label: 'Verified accounts only', detail: 'Only accounts X has verified.' },
  { value: 'ALLOWLIST', label: 'Only people I choose', detail: 'Nobody else gets a reply.' },
];

/**
 * The providers the simplified setup offers, from the catalogue.
 *
 * This was a hand-written list that had already drifted from the one the rest
 * of the product uses -- it called Anthropic "Claude" where every other screen
 * said "Claude (Anthropic)". Membership and wording now come from one place, so
 * a provider added to the catalogue appears here without touching this file.
 */
const PROVIDERS: { kind: ProviderCredential['provider']; label: string; needsKey: boolean; hint: string }[] =
  EASY_SETUP_PROVIDERS.map((kind) => ({
    kind: kind as ProviderCredential['provider'],
    label: PROVIDER_CATALOGUE[kind].label,
    needsKey: PROVIDER_CATALOGUE[kind].requiresApiKey,
    hint: PROVIDER_CATALOGUE[kind].hint,
  }));


interface Draft {
  name: string;
  avatarUrl: string;
  handle: string;
  setup: EasySetupType;
  providerKind: ProviderCredential['provider'];
  apiKey: string;
  baseUrl: string;
  model: string;
  /** The model that reads images. Blank means the agent will not read any. */
  visionModel: string;
  examplesText: string;
  caresText: string;
  allowlistText: string;
  avoidsText: string;
}

const EMPTY: Draft = {
  name: '',
  avatarUrl: '',
  handle: '',
  setup: {
    character: {
      name: '',
      description: '',
      personality: '',
      tone: '',
      caresAbout: [],
      speaksLike: '',
      examples: [],
      preset: 'CONCISE',
    },
    replies: {
      audience: 'EXCEPT_SPAM',
      selectivity: 'BALANCED',
      filters: {
        spam: true,
        massTags: true,
        repetition: true,
        blocked: true,
        verifiedOnly: false,
        directMentionsOnly: false,
        repliesToOwnPosts: true,
        repliesInConversations: true,
      },
      allowlist: [],
    },
    emoji: { use: 'MINIMAL', allowed: [], maxPerMessage: 1, messagesPercent: 25 },
    language: 'MIRROR',
    languageDetail: '',
    posting: { enabled: false, frequency: 'OCCASIONALLY' },
    operation: 'REVIEW_FIRST',
  },
  providerKind: 'openrouter',
  apiKey: '',
  baseUrl: '',
  model: '',
  visionModel: '',
  examplesText: '',
  caresText: '',
  allowlistText: '',
  avoidsText: '',
};

function list(text: string): string[] {
  return text
    .split(/[\n,]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export function EasySetup() {
  const navigate = useNavigate();
  const [step, setStep] = useState(0);
  const [draft, setDraft] = useState<Draft>(EMPTY);
  const [agentId, setAgentId] = useState<string | null>(null);
  const [accountId, setAccountId] = useState<string | null>(null);
  const [providerId, setProviderId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [blockers, setBlockers] = useState<Blocker[]>([]);
  const [draftCompleteness, setDraftCompleteness] = useState<CharacterDraft['completeness'] | null>(null);
  const [installingVoice, setInstallingVoice] = useState(false);

  const providers = useResource<{ items: ProviderCredential[] }>('/api/providers');

  /**
   * What the server says about this agent, not what this screen is holding.
   *
   * The review summary used to read the local draft: it showed the provider and
   * model somebody had typed, while the blocker list underneath -- which asks
   * the server -- said no model was connected. One screen contradicting itself,
   * and the draft was the half that was wrong.
   *
   * Only fetched on the review step, because that is the only place the answer
   * is used and it costs a round trip.
   */
  const preflight = useResource<PreflightResult>(
    agentId && step === 7 ? `/api/agents/${agentId}/preflight` : null,
    [agentId, step],
  );
  const savedModels = useResource<{ items: { role: string; model: string; provider: string }[] }>(
    agentId && step === 7 ? `/api/agents/${agentId}/models` : null,
    [agentId, step],
  );

  /**
   * The credential the model should be attached to.
   *
   * `providerId` is only set by the connect handler, so somebody whose provider
   * is already connected -- a returning owner, or anyone who stepped back --
   * had nothing for Continue to attach a model to, and the model was dropped
   * again for a different reason than the first. Falling back to the stored
   * credential for the selected kind closes that second path.
   */
  const effectiveProviderId =
    providerId ?? (providers.data?.items ?? []).find((p) => p.provider === draft.providerKind && p.enabled)?.id ?? null;

  /** The primary role as the server has it, or null when none is stored. */
  const savedPrimary = (savedModels.data?.items ?? []).find((m) => m.role === 'primary') ?? null;

  /**
   * What still needs sorting, asked of the server rather than guessed.
   *
   * `blockers` holds the answer from the last Start attempt; this is the answer
   * as of opening review. Preferring the fresher of the two means the list is
   * right before anybody presses anything, which is when it is useful.
   */
  const reviewBlockers = preflight.data?.blockers ?? blockers;

  const set = (patch: Partial<Draft>) => setDraft((d) => ({ ...d, ...patch }));
  const setSetup = (patch: Partial<EasySetupType>) => setDraft((d) => ({ ...d, setup: { ...d.setup, ...patch } }));

  const providerSpec = PROVIDERS.find((p) => p.kind === draft.providerKind) ?? PROVIDERS[0]!;

  /**
   * Folds a built character into the wizard's own fields.
   *
   * Deliberately not saved here: it becomes the contents of the form, so
   * whoever built it reads and edits it before it is anybody's agent.
   */
  const applyDraft = (built: CharacterDraft) => {
    setDraftCompleteness(built.completeness);
    setDraft((d) => ({
      ...d,
      name: built.answers.name.trim() || d.name,
      caresText: built.answers.caresAbout.join(', '),
      examplesText: built.answers.examples.join('\n'),
      avoidsText: built.answers.avoids.join('\n'),
      setup: {
        ...d.setup,
        character: {
          ...d.setup.character,
          description: built.answers.description,
          personality: built.answers.personality,
          tone: built.answers.tone,
          speaksLike: built.answers.speaksLike,
          // Hand-written or model-written, it is no longer one of the presets.
          preset: 'CUSTOM',
        },
      },
    }));
  };

  /** Everything the wizard has collected, in the shape the API stores. */
  const currentSetup = (): EasySetupType => ({
    ...draft.setup,
    character: {
      ...draft.setup.character,
      name: draft.name.trim(),
      caresAbout: list(draft.caresText),
      examples: list(draft.examplesText),
    },
    replies: { ...draft.setup.replies, allowlist: list(draft.allowlistText) },
  });

  /** Creates the agent so the rest of the flow has something to attach to. */
  const ensureAgent = async () => {
    if (agentId) return agentId;
    const id = await createAgent({
      name: draft.name,
      avatarUrl: draft.avatarUrl,
      // Nothing acts until Review, whatever is chosen later on.
      policy: { automation: { mode: 'MANUAL_ONLY', dryRunDefault: false } },
    });
    setAgentId(id);
    return id;
  };

  /**
   * Writes whichever models the intelligence step is holding.
   *
   * Idempotent: `PUT /models` upserts on (agent, role), so calling this from
   * both the connect handler and Continue is safe and the second call is a
   * no-op when nothing changed.
   */
  const persistModels = async (id: string, credentialId: string) => {
    const model = draft.model.trim();
    if (model) await saveModel(id, { role: 'primary', providerCredentialId: credentialId, model });
    const vision = draft.visionModel.trim();
    if (vision) {
      await saveModel(id, {
        role: 'vision',
        providerCredentialId: credentialId,
        model: vision,
        // Reasoning tokens are charged against the same ceiling as the answer,
        // so a limit chosen for two sentences is spent before the answer starts.
        parameters: { maxTokens: 1500 },
      });
    }
  };

  const advance = async () => {
    setBusy(true);
    setError(null);
    try {
      if (step === 0) await ensureAgent();
      /*
        Leaving the intelligence step saves the model.

        It used to be written only inside the provider's "Test and connect"
        handler, so typing a model and pressing Continue -- the obvious order,
        since you test the key first and choose the model after -- discarded it
        silently. The agent then had a working credential, no primary model, and
        a setup screen still reporting success.
      */
      if (step === 2 && agentId && effectiveProviderId) await persistModels(agentId, effectiveProviderId);
      setStep((s) => s + 1);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'That could not be saved.');
    } finally {
      setBusy(false);
    }
  };

  /** Writes every answer through the same endpoints the Advanced screens use. */
  const start = async () => {
    setBusy(true);
    setError(null);
    try {
      const id = await ensureAgent();
      await put(`/api/agents/${id}/easy`, currentSetup());

      // Checked before activating rather than after: an agent that goes ACTIVE
      // and fails on its first job has told nobody anything useful.
      const outcome = await startAgent(id);
      if (!outcome.started) {
        setBlockers(outcome.blockers);
        setBusy(false);
        return;
      }

      navigate(`/agents/${id}`);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'The agent could not be started.');
      setBusy(false);
    }
  };

  /** Keeps everything configured, leaves the agent stopped, and goes to it. */
  const finishLater = async () => {
    setBusy(true);
    setError(null);
    try {
      const id = await ensureAgent();
      await put(`/api/agents/${id}/easy`, currentSetup());
      navigate(`/agents/${id}`);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'That could not be saved.');
      setBusy(false);
    }
  };

  const canAdvance = step !== 0 || draft.name.trim().length > 0;

  return (
    <main className="mx-auto max-w-2xl px-6 pb-32 pt-32 sm:px-10 sm:pt-40">
      <FadeIn>
        <div className="mb-6 flex items-baseline justify-between gap-4">
          <p className="eyebrow">
            Step {step + 1} of {STEPS.length}
          </p>
          <Link to="/agents/new/advanced" className="font-mono text-[10px] uppercase tracking-[0.18em] text-bone-faint hover:text-bone-dim">
            Advanced setup
          </Link>
        </div>
      </FadeIn>
      <AnimatedText as="h1" key={step} text={STEPS[step]!} className="monument mb-6 text-[13vw] leading-[0.85] sm:text-[6vw]" />

      <div
        className="mb-12 flex gap-1.5"
        role="progressbar"
        aria-valuenow={step + 1}
        aria-valuemin={1}
        aria-valuemax={STEPS.length}
        aria-label="Setup progress"
      >
        {STEPS.map((label, index) => (
          <span
            key={label}
            className={`h-0.5 flex-1 rounded-full transition-colors duration-500 ${index <= step ? 'bg-signal-calm' : 'bg-ink-line'}`}
          />
        ))}
      </div>

      <div className="min-h-[20rem] space-y-6">
        {step === 0 && (
          <>
            <p className="text-[15px] font-light leading-relaxed text-bone-dim">
              An agent is a character with an account, a model, and rules about who it answers. This takes about two
              minutes.
            </p>
            {/*
              The other way in, offered before anything is typed: an owner who
              wants the agent modelled on a real account and taught a real
              project should not have to discover that research exists.
            */}
            <Link
              to="/agents/new/research"
              className="block rounded-lg border border-ink-line px-4 py-3.5 transition-colors hover:border-bone-faint"
            >
              <span className="block text-sm text-bone">Start from research instead</span>
              <span className="mt-1 block text-[12px] leading-relaxed text-bone-faint">
                Model it on an X account and teach it a project from its own documentation. You see every setting, with the
                evidence behind it, before anything is applied.
              </span>
            </Link>
            {/* Starting from somebody else's published voice instead of writing one. */}
            <button
              type="button"
              onClick={() => setInstallingVoice(true)}
              className="block w-full rounded-lg border border-ink-line px-4 py-3.5 text-left transition-colors hover:border-bone-faint"
            >
              <span className="block text-sm text-bone">Install a published voice instead</span>
              <span className="mt-1 block text-[12px] leading-relaxed text-bone-faint">
                Take how another agent sounds from Studio or from a file. You read all of it first, and the new agent starts switched
                off with no account, permission or memory.
              </span>
            </button>
            <Field label="What is it called?" htmlFor="name">
              <input
                id="name"
                autoFocus
                className="field"
                value={draft.name}
                onChange={(e) => set({ name: e.target.value })}
                placeholder="Atlas"
              />
            </Field>
            <div className="grid gap-6 sm:grid-cols-[auto_1fr] sm:items-start">
              <AgentGlyph agentId="preview" name={draft.name || 'Agent'} imageUrl={draft.avatarUrl || null} size="lg" />
              <Field label="Profile picture" htmlFor="avatar" hint="Any image URL. Leave blank for a generated mark.">
                <input
                  id="avatar"
                  className="field"
                  value={draft.avatarUrl}
                  onChange={(e) => set({ avatarUrl: e.target.value })}
                  placeholder="https://..."
                />
              </Field>
            </div>
          </>
        )}

        {step === 1 && (
          <ConnectX
            agentId={agentId}
            handle={draft.handle}
            onHandle={(handle) => set({ handle })}
            accountId={accountId}
            onAccount={setAccountId}
          />
        )}

        {step === 3 && (
          <>
            {agentId && (
              <CharacterBuilder
                agentId={agentId}
                onDraft={(draft) => applyDraft(draft)}
              />
            )}

            {draftCompleteness && (
              <div className="rounded-xl border border-ink-line p-5">
                <CompletenessBar completeness={draftCompleteness} />
              </div>
            )}

            <p className="pt-2 text-[13px] leading-relaxed text-bone-faint">
              Or fill it in yourself. Anything the builder produced is editable below.
            </p>

            <Field label="Who is this?" htmlFor="description" hint="One line. Shown wherever the agent is listed.">
              <input
                id="description"
                className="field"
                value={draft.setup.character.description}
                onChange={(e) => setSetup({ character: { ...draft.setup.character, description: e.target.value } })}
                placeholder="Watches protocol governance and says what changed."
              />
            </Field>

            <Field label="How do they speak?" hint="A starting point. Everything here stays editable afterwards.">
              <ChoiceGroup label="How do they speak?" className="grid gap-2 sm:grid-cols-2">
                {(Object.keys(EASY_STYLE_PRESETS) as Exclude<EasyStylePreset, 'CUSTOM'>[]).map((preset) => (
                  <ChoiceOption
                    key={preset}
                    selected={draft.setup.character.preset === preset}
                    onSelect={() => setSetup({ character: { ...draft.setup.character, preset, tone: '', speaksLike: '' } })}
                    className={`rounded-lg border px-3.5 py-3 text-left transition-colors ${
                      draft.setup.character.preset === preset
                        ? 'border-signal-calm/60 bg-signal-calm/[0.07] text-bone'
                        : 'border-ink-line text-bone-dim hover:border-bone-faint'
                    }`}
                  >
                    <span className="block text-sm">{EASY_STYLE_PRESETS[preset].label}</span>
                    <span className="mt-1 block text-[11px] text-bone-faint">{EASY_STYLE_PRESETS[preset].blurb}</span>
                    {/*
                      The sentences the model is actually given, shown on the
                      chosen one. A label is a promise; this is the instruction
                      that has to keep it, and somebody picking a voice should
                      be able to read it.
                    */}
                    {draft.setup.character.preset === preset && (
                      <span className="mt-2 block border-t border-ink-line pt-2 text-[10px] leading-relaxed text-bone-faint">
                        {EASY_STYLE_PRESETS[preset].tone} {EASY_STYLE_PRESETS[preset].style}
                      </span>
                    )}
                  </ChoiceOption>
                ))}
              </ChoiceGroup>
            </Field>

            <Field label="Personality" htmlFor="personality">
              <textarea
                id="personality"
                rows={3}
                className="field resize-y"
                value={draft.setup.character.personality}
                onChange={(e) => setSetup({ character: { ...draft.setup.character, personality: e.target.value } })}
                placeholder="Sceptical, patient, allergic to hype."
              />
            </Field>

            <Field label="What do they care about?" htmlFor="cares" hint="One per line, or comma separated.">
              <textarea
                id="cares"
                rows={2}
                className="field resize-y"
                value={draft.caresText}
                onChange={(e) => set({ caresText: e.target.value })}
                placeholder="governance, token distribution"
              />
            </Field>

            <Field
              label="What language should it reply in?"
              hint="With no rule it answers in whatever language it was written to, which surprises most people the first time it happens."
            >
              <ChoiceGroup label="What language does it reply in?" className="grid gap-2 sm:grid-cols-3">
                {(
                  [
                    ['MIRROR', 'Match the message', 'Polish in, Polish out'],
                    ['ENGLISH', 'Always English', 'Whatever it was asked in'],
                    ['CUSTOM', 'Something else', 'Write the rule yourself'],
                  ] as const
                ).map(([value, label, hint]) => (
                  <ChoiceOption
                    key={value}
                    selected={draft.setup.language === value}
                    onSelect={() => setSetup({ language: value })}
                    className={`rounded-lg border px-3.5 py-3 text-left transition-colors ${
                      draft.setup.language === value
                        ? 'border-signal-calm/60 bg-signal-calm/[0.07] text-bone'
                        : 'border-ink-line text-bone-dim hover:border-bone-faint'
                    }`}
                  >
                    <span className="block text-sm">{label}</span>
                    <span className="mt-1 block text-[11px] text-bone-faint">{hint}</span>
                  </ChoiceOption>
                ))}
              </ChoiceGroup>
            </Field>

            {draft.setup.language === 'CUSTOM' && (
              <Field label="Which language?" htmlFor="lang-detail">
                <input
                  id="lang-detail"
                  className="field"
                  value={draft.setup.languageDetail}
                  onChange={(e) => setSetup({ languageDetail: e.target.value })}
                  placeholder="Always reply in Simplified Chinese."
                />
              </Field>
            )}

            <Field label="Emoji" hint="Models left alone put one in every sentence, which is the fastest way to read as a bot.">
              <ChoiceGroup label="How much emoji?" className="grid gap-2 sm:grid-cols-2">
                {(
                  [
                    ['NONE', 'None at all', 'Not even when the other person uses them'],
                    ['MINIMAL', 'Rarely', 'At most one, and only when it earns its place'],
                    ['SELECTED', 'Only ones I pick', 'From a list you choose'],
                    ['UNRESTRICTED', 'No rule', 'Whatever the model does'],
                  ] as const
                ).map(([value, label, hint]) => (
                  <ChoiceOption
                    key={value}
                    selected={draft.setup.emoji.use === value}
                    onSelect={() => setSetup({ emoji: { ...draft.setup.emoji, use: value } })}
                    className={`rounded-lg border px-3.5 py-3 text-left transition-colors ${
                      draft.setup.emoji.use === value
                        ? 'border-signal-calm/60 bg-signal-calm/[0.07] text-bone'
                        : 'border-ink-line text-bone-dim hover:border-bone-faint'
                    }`}
                  >
                    <span className="block text-sm">{label}</span>
                    <span className="mt-1 block text-[11px] text-bone-faint">{hint}</span>
                  </ChoiceOption>
                ))}
              </ChoiceGroup>
            </Field>

            {draft.setup.emoji.use === 'SELECTED' && (
              <Field label="Which ones?" htmlFor="emoji-allowed" hint="Paste the emoji it may use. Anything else is removed.">
                <input
                  id="emoji-allowed"
                  className="field text-lg"
                  value={draft.setup.emoji.allowed.join(' ')}
                  onChange={(e) =>
                    setSetup({
                      emoji: { ...draft.setup.emoji, allowed: [...e.target.value.matchAll(/\p{Extended_Pictographic}/gu)].map((m) => m[0]) },
                    })
                  }
                  placeholder="🔥 👀 🫡"
                />
              </Field>
            )}

            {(draft.setup.emoji.use === 'MINIMAL' || draft.setup.emoji.use === 'SELECTED') && (
              <div className="grid gap-6 sm:grid-cols-2">
                <Field label="At most, per message" htmlFor="emoji-max">
                  <input
                    id="emoji-max"
                    type="number"
                    min={0}
                    max={5}
                    className="field"
                    value={draft.setup.emoji.maxPerMessage}
                    onChange={(e) => setSetup({ emoji: { ...draft.setup.emoji, maxPerMessage: Number(e.target.value) || 0 } })}
                  />
                </Field>
                <Field label="In how many messages" htmlFor="emoji-share" hint={`About ${draft.setup.emoji.messagesPercent}% of them.`}>
                  <input
                    id="emoji-share"
                    type="range"
                    min={0}
                    max={100}
                    step={5}
                    className="w-full"
                    value={draft.setup.emoji.messagesPercent}
                    onChange={(e) => setSetup({ emoji: { ...draft.setup.emoji, messagesPercent: Number(e.target.value) } })}
                  />
                </Field>
              </div>
            )}

            <Field
              label="Things they would say"
              htmlFor="examples"
              hint="Optional, and the single most useful thing you can give it. One per line."
            >
              <textarea
                id="examples"
                rows={4}
                className="field resize-y"
                value={draft.examplesText}
                onChange={(e) => set({ examplesText: e.target.value })}
                placeholder={'Distribution changed. The vote did not.\nThat number is annualised. It should not be.'}
              />
            </Field>
          </>
        )}

        {step === 2 && (
          <ConnectAI
            spec={providerSpec}
            draft={draft}
            set={set}
            providers={providers.data?.items ?? []}
            providerId={providerId}
            onProvider={setProviderId}
            onProvidersChanged={() => providers.reload()}
            agentId={agentId}
          />
        )}

        {step === 4 && (
          <>
            <Field label="Who should it answer?">
              <ChoiceGroup label="Who should it answer?" className="space-y-2">
                {AUDIENCE_OPTIONS.map((option) => (
                  <ChoiceOption
                    key={option.value}
                    selected={draft.setup.replies.audience === option.value}
                    onSelect={() =>
                      setSetup({
                        replies: {
                          ...draft.setup.replies,
                          audience: option.value,
                          filters: {
                            ...draft.setup.replies.filters,
                            verifiedOnly: option.value === 'VERIFIED_ONLY',
                          },
                        },
                      })
                    }
                    className={`block w-full rounded-lg border px-3.5 py-3 text-left transition-colors ${
                      draft.setup.replies.audience === option.value
                        ? 'border-signal-calm/60 bg-signal-calm/[0.07] text-bone'
                        : 'border-ink-line text-bone-dim hover:border-bone-faint'
                    }`}
                  >
                    <span className="block text-sm">{option.label}</span>
                    <span className="mt-1 block text-[11px] text-bone-faint">{option.detail}</span>
                  </ChoiceOption>
                ))}
              </ChoiceGroup>
            </Field>

            {draft.setup.replies.audience === 'ALLOWLIST' && (
              <Field label="Who?" htmlFor="allowlist" hint="Handles, without the @. One per line.">
                <textarea
                  id="allowlist"
                  rows={3}
                  className="field resize-y"
                  value={draft.allowlistText}
                  onChange={(e) => set({ allowlistText: e.target.value })}
                  placeholder="alice"
                />
              </Field>
            )}

            <Field label="How selective should it be?">
              <ChoiceGroup label="How selective should it be?" className="grid gap-2 sm:grid-cols-3">
                {(
                  [
                    ['ALMOST_EVERYTHING', 'Reply to almost everything'],
                    ['BALANCED', 'Balanced'],
                    ['ONLY_WHEN_USEFUL', 'Only when it has something useful to say'],
                  ] as const
                ).map(([value, label]) => (
                  <ChoiceOption
                    key={value}
                    selected={draft.setup.replies.selectivity === value}
                    onSelect={() => setSetup({ replies: { ...draft.setup.replies, selectivity: value } })}
                    className={`rounded-lg border px-3.5 py-3 text-left text-sm transition-colors ${
                      draft.setup.replies.selectivity === value
                        ? 'border-signal-calm/60 bg-signal-calm/[0.07] text-bone'
                        : 'border-ink-line text-bone-dim hover:border-bone-faint'
                    }`}
                  >
                    {label}
                  </ChoiceOption>
                ))}
              </ChoiceGroup>
            </Field>

            <div className="space-y-3 border-t border-ink-line pt-6">
              <EvidenceCardControl
                checked={draft.setup.replies.evidenceCards ?? false}
                onChange={(v) => setSetup({ replies: { ...draft.setup.replies, evidenceCards: v } })}
              />
              <Toggle
                checked={draft.setup.replies.filters.massTags}
                onChange={(v) =>
                  setSetup({ replies: { ...draft.setup.replies, filters: { ...draft.setup.replies.filters, massTags: v } } })
                }
                label="Ignore mass-tag spam"
                description="A post tagging a dozen accounts at once is rarely addressed to any of them."
              />
              <Toggle
                checked={draft.setup.replies.filters.repetition}
                onChange={(v) =>
                  setSetup({ replies: { ...draft.setup.replies, filters: { ...draft.setup.replies.filters, repetition: v } } })
                }
                label="Do not answer the same person over and over"
                description="At most a few replies to one account in an hour."
              />
              <Toggle
                checked={draft.setup.replies.filters.repliesToOwnPosts}
                onChange={(v) =>
                  setSetup({
                    replies: { ...draft.setup.replies, filters: { ...draft.setup.replies.filters, repliesToOwnPosts: v } },
                  })
                }
                label="Watch its own posts for replies"
                description="Some replies never produce a notification. This is how it sees them."
              />
              <Toggle
                checked={draft.setup.replies.filters.directMentionsOnly}
                onChange={(v) =>
                  setSetup({
                    replies: { ...draft.setup.replies, filters: { ...draft.setup.replies.filters, directMentionsOnly: v } },
                  })
                }
                label="Only when it is named"
                description="Ignores replies in a conversation that do not mention it."
              />
            </div>
          </>
        )}

        {step === 5 && (
          <>
            <Toggle
              checked={draft.setup.posting.enabled}
              onChange={(v) => setSetup({ posting: { ...draft.setup.posting, enabled: v } })}
              label="Make posts of its own"
              description="It writes from things it has actually thought about in conversations. With nothing to say, it says nothing."
            />
            {draft.setup.posting.enabled && (
              <Field label="How often?" hint="A ceiling, not a schedule. It stays quiet when it has nothing worth posting.">
                <ChoiceGroup label="How often should it post?" className="grid gap-2 sm:grid-cols-3">
                  {(
                    [
                      ['OCCASIONALLY', 'Occasionally'],
                      ['FEW_PER_DAY', 'A few times a day'],
                      ['DAILY', 'About daily'],
                    ] as const
                  ).map(([value, label]) => (
                    <ChoiceOption
                      key={value}
                      selected={draft.setup.posting.frequency === value}
                      onSelect={() => setSetup({ posting: { ...draft.setup.posting, frequency: value } })}
                      className={`rounded-lg border px-3.5 py-3 text-sm transition-colors ${
                        draft.setup.posting.frequency === value
                          ? 'border-signal-calm/60 bg-signal-calm/[0.07] text-bone'
                          : 'border-ink-line text-bone-dim hover:border-bone-faint'
                      }`}
                    >
                      {label}
                    </ChoiceOption>
                  ))}
                </ChoiceGroup>
              </Field>
            )}
          </>
        )}

        {step === 6 && (
          <Field label="How should it operate?">
            <ChoiceGroup label="How should it operate?" className="space-y-2">
              {(
                [
                  [
                    'REVIEW_FIRST',
                    'Review first',
                    'It writes the reply and waits for you to approve or edit it. Start here if you are not sure.',
                  ],
                  ['AUTOMATIC', 'Automatic', 'It replies and posts on its own, within the rules you just set.'],
                ] as const
              ).map(([value, label, detail]) => (
                <ChoiceOption
                  key={value}
                  selected={draft.setup.operation === value}
                  onSelect={() => setSetup({ operation: value })}
                  className={`block w-full rounded-lg border px-3.5 py-3 text-left transition-colors ${
                    draft.setup.operation === value
                      ? 'border-signal-calm/60 bg-signal-calm/[0.07] text-bone'
                      : 'border-ink-line text-bone-dim hover:border-bone-faint'
                  }`}
                >
                  <span className="block text-sm">{label}</span>
                  <span className="mt-1 block text-[11px] text-bone-faint">{detail}</span>
                </ChoiceOption>
              ))}
            </ChoiceGroup>
          </Field>
        )}

        {step === 7 && (
          <div className="space-y-5">
            <div className="flex items-center gap-5">
              <AgentGlyph agentId={agentId ?? 'preview'} name={draft.name || 'Agent'} imageUrl={draft.avatarUrl || null} size="lg" />
              <div className="min-w-0">
                <p className="truncate text-3xl font-light text-bone">{draft.name || 'Untitled'}</p>
                {draft.handle && (
                  <p className="mt-1 font-mono text-[11px] text-bone-faint">@{draft.handle.replace(/^@/, '')}</p>
                )}
              </div>
            </div>
            <dl className="divide-y divide-ink-line rounded-xl border border-ink-line">
              <Row
                label="Account"
                value={draft.handle ? `@${draft.handle.replace(/^@/, '')}` : 'Not connected'}
                verbatim={Boolean(draft.handle)}
              />
              {/*
                Read back from the server, so this row cannot claim a model the
                agent does not actually have. The exact provider id is shown as
                stored -- never prettified -- because a model id that has been
                title-cased for display is no longer the id.
              */}
              <Row
                label="AI"
                value={
                  savedPrimary
                    ? `${providerLabel(savedPrimary.provider)} · ${savedPrimary.model}`
                    : savedModels.loading
                      ? 'Checking...'
                      : 'Not configured yet'
                }
                verbatim={Boolean(savedPrimary)}
              />
              <Row
                label="Replies"
                value={AUDIENCE_OPTIONS.find((o) => o.value === draft.setup.replies.audience)!.label.toLowerCase()}
              />
              <Row
                label="Posts"
                value={
                  draft.setup.posting.enabled
                    ? draft.setup.posting.frequency.toLowerCase().replace(/_/g, ' ')
                    : 'Off'
                }
              />
              <Row label="Operation" value={draft.setup.operation === 'AUTOMATIC' ? 'Automatic' : 'Review first'} />
              <Row label="Character" value={draft.setup.character.preset.toLowerCase()} />
            </dl>
            {!draft.handle && (
              <p className="text-[13px] leading-relaxed text-bone-faint">
                With no X account connected it will run, but it has nothing to read. You can connect one from its page.
              </p>
            )}
            <Blockers blockers={reviewBlockers} agentId={agentId} heading="Nearly. This needs sorting first:" />
            {error && <ErrorPanel title="The agent could not be started." detail={error} />}
          </div>
        )}

        {step !== 7 && error && <ErrorPanel title="That did not work." detail={error} />}
      </div>

      <div className="mt-12 flex items-center justify-between gap-4 border-t border-ink-line pt-6">
        <button
          type="button"
          className="btn-quiet"
          onClick={() => (step === 0 ? navigate('/') : setStep(step - 1))}
          disabled={busy}
        >
          <ArrowLeft className="h-4 w-4" aria-hidden />
          {step === 0 ? 'Cancel' : 'Back'}
        </button>
        {step < STEPS.length - 1 ? (
          <button type="button" className="btn-primary" onClick={() => void advance()} disabled={!canAdvance || busy}>
            {busy ? <Spinner /> : null}
            Continue
            <ArrowRight className="h-4 w-4" aria-hidden />
          </button>
        ) : (
          <div className="flex flex-wrap items-center justify-end gap-2">
            {/*
              Skipping a step has to lead somewhere. Without this the only way
              out of the last screen was Start, which refuses when nothing is
              connected — so anybody who skipped X was stuck on a finished
              wizard with no way to keep what they had made.
            */}
            <button type="button" className="btn-quiet" onClick={() => void finishLater()} disabled={busy}>
              Save and finish later
            </button>
            <button type="button" className="btn-primary" onClick={() => void start()} disabled={busy}>
              {busy ? <Spinner /> : <Check className="h-4 w-4" aria-hidden />}
              Start agent
            </button>
          </div>
        )}
      </div>
      <Modal open={installingVoice} onClose={() => setInstallingVoice(false)} title="Install a voice" wide>
        <VoiceInstallPanel
          onInstalled={(id) => {
            setInstallingVoice(false);
            navigate(`/agents/${id}`);
          }}
        />
      </Modal>
    </main>
  );
}

/**
 * Connecting X, without asking anybody what CDP is.
 *
 * Underneath this is the same real Google Chrome pipeline as everywhere else:
 * AI17Z starts Chrome with a profile kept for this account and the person signs
 * in by hand, once. None of that appears here; it is all under Advanced.
 */
function ConnectX({
  agentId,
  handle,
  onHandle,
  accountId,
  onAccount,
}: {
  agentId: string | null;
  handle: string;
  onHandle: (value: string) => void;
  accountId: string | null;
  onAccount: (id: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Which network is being connected, until an account exists and says for itself.
  const [network, setNetwork] = useState<EasyNetwork>('x');
  const networkName = getNetworkProfile(network)?.displayName ?? network;
  const account = useResource<{ account: AccountRow }>(accountId ? `/api/accounts/${accountId}/session` : null, [
    accountId,
  ]);

  // While a sign-in is in flight the state changes underneath us, so this
  // follows it rather than making somebody press refresh.
  const status = account.data?.account.status ?? null;
  const settled = status === 'CONNECTED' || status === null;
  usePolling(() => account.reload(), 2_000, Boolean(accountId) && !settled);

  const connect = async () => {
    // Bluesky is connected by its own form above; this is the browser sign-in.
    if (!agentId || network === 'bluesky') return;
    setBusy(true);
    setError(null);
    try {
      const clean = handle.trim().replace(/^@/, '');
      /*
        Through the shared layer, which is also where the trigger types come
        from. This wrote `['MENTION', 'REPLY']` out by hand -- correct today,
        and a second copy of a default whose whole history is having been wrong
        once: defaulting a link to MENTION alone meant two of the four radar
        monitors had every REPLY they found dropped at ingest.
      */
      const created = await connectAccount(agentId, {
        channel: network,
        handle: clean,
        displayName: clean,
      });
      onAccount(created.id);

      // An account already signed in needs no sign-in window. Opening one would
      // close over a working session and ask somebody to log in again.
      if (created.status !== 'CONNECTED') {
        await post(`/api/accounts/${created.id}/session/tasks`, { kind: 'OPEN_AUTH' });
      }
    } catch (e) {
      setError(e instanceof ApiError ? e.message : `${networkName} could not be connected.`);
    } finally {
      setBusy(false);
    }
  };

  const cancel = async () => {
    if (!accountId) return;
    await post(`/api/accounts/${accountId}/session/tasks`, { kind: 'CANCEL_AUTH' }).catch(() => undefined);
    account.reload();
  };

  const onBluesky = account.data?.account.channel === 'bluesky';

  if (status === 'CONNECTED') {
    return (
      <div className="space-y-4">
        <div className="flex items-center gap-3 rounded-lg border border-signal-live/40 bg-signal-live/[0.06] px-4 py-4">
          <StatusDot state="live" />
          <div className="min-w-0">
            <p className="break-words text-sm text-bone">@{account.data?.account.handle}</p>
            <p className="mt-0.5 text-[11px] text-bone-faint">
              {onBluesky
                ? 'Connected to Bluesky with an app password. It is stored sealed and never shown again.'
                : 'Connected. Signed in through your own Google Chrome.'}
            </p>
          </div>
        </div>
      </div>
    );
  }

  if (accountId && account.data && !onBluesky) {
    return (
      <div className="space-y-4">
        <SignInProgress account={account.data.account} onCancel={() => void cancel()} cancelling={false} />
        <p className="text-[13px] leading-relaxed text-bone-faint">
          A Chrome window is opening. Sign in there and this page follows along on its own.
        </p>
      </div>
    );
  }

  if (network === 'bluesky') {
    return (
      <div className="space-y-6">
        <NetworkChoice network={network} onChange={setNetwork} />
        <BlueskyConnect
          submitLabel="Connect Bluesky"
          onConnected={async (created) => {
            if (!agentId) return;
            await linkAccount(agentId, created.id);
            onHandle(created.handle);
            onAccount(created.id);
          }}
        />
        {!agentId && <p className="text-[12px] text-bone-faint">The agent is created when you continue from the first step.</p>}
        <p className="text-[12px] text-bone-faint">You can skip this and connect an account later from the agent page.</p>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <NetworkChoice network={network} onChange={setNetwork} />
      <p className="text-[15px] font-light leading-relaxed text-bone-dim">
        AI17Z opens a real Chrome window with a profile kept for this account. You sign in once, by hand; it is
        remembered after that.
      </p>
      <Field label="Which account?" htmlFor="handle" hint={`The ${networkName} username it will post from, without the @.`}>
        <input
          id="handle"
          className="field"
          value={handle}
          onChange={(e) => onHandle(e.target.value)}
          placeholder="your_handle"
        />
      </Field>
      <button
        type="button"
        className="btn-primary"
        onClick={() => void connect()}
        disabled={busy || !handle.trim() || !agentId}
      >
        {busy ? <Spinner /> : null}
        Connect {networkName}
      </button>
      <p className="text-[12px] text-bone-faint">You can skip this and connect an account later from the agent page.</p>
      {error && <ErrorPanel title={`${networkName} could not be connected.`} detail={error} />}
    </div>
  );
}

/** The networks the connect step offers. */
type EasyNetwork = 'x' | 'threads' | 'bluesky';

/** Which network. One button each, because it is the only thing this step asks before the account itself. */
function NetworkChoice({ network, onChange }: { network: EasyNetwork; onChange: (value: EasyNetwork) => void }) {
  return (
    <div className="grid grid-cols-3 gap-2" role="group" aria-label="Which network">
      {(['x', 'threads', 'bluesky'] as const).map((option) => (
        <button
          key={option}
          type="button"
          aria-pressed={network === option}
          onClick={() => onChange(option)}
          className={`rounded-lg border px-3.5 py-3 text-left text-sm transition-colors ${network === option ? 'border-signal-calm/60 bg-signal-calm/[0.07] text-bone' : 'border-ink-line text-bone-dim hover:border-bone-faint'}`}
        >
          <span className="block">{getNetworkProfile(option)?.displayName ?? option}</span>
          <span className="mt-1 block text-[11px] text-bone-faint">
            {option === 'bluesky' ? 'An app password, no browser' : 'You sign in once, in Chrome'}
          </span>
        </button>
      ))}
    </div>
  );
}

/** Choosing the model. Only what is actually required for the one chosen. */
function ConnectAI({
  spec,
  draft,
  set,
  providers,
  providerId,
  onProvider,
  onProvidersChanged,
  agentId,
}: {
  spec: (typeof PROVIDERS)[number];
  draft: Draft;
  set: (patch: Partial<Draft>) => void;
  providers: ProviderCredential[];
  providerId: string | null;
  onProvider: (id: string) => void;
  /**
   * Re-reads the credential list after it changes.
   *
   * The list was fetched once at mount and never again, which caused two
   * separate faults from one stale array: the "is this provider already
   * connected" lookup stayed empty, so pressing connect twice tried to create a
   * duplicate and hit the unique index; and the models the provider had just
   * returned never arrived, so the model pickers had nothing to offer while the
   * screen said it had found three.
   */
  onProvidersChanged: () => void;
  agentId: string | null;
}) {
  const [busy, setBusy] = useState(false);
  /**
   * The outcome of the last connect attempt.
   *
   * `needsModel` is the state the screen could not previously express: the key
   * works and there is still no model, which is neither success nor failure and
   * must not be reported as either.
   */
  const [result, setResult] = useState<{ ok: boolean; detail: string; needsModel?: boolean } | null>(null);

  /*
    Which of the provider's models can read an image.

    Matched on the name, which is the only signal a provider list gives. Wrong
    in the harmless direction: a bad guess is a suggestion somebody can ignore
    or overwrite, and an empty list simply means no placeholder.
  */
  const visionCandidates = useMemo(
    () =>
      (providers.find((p) => p.provider === draft.providerKind)?.availableModels ?? []).filter((m) =>
        /vision|vl\b|multimodal|omni|sonnet|gpt-4o|gemini/i.test(m),
      ),
    [providers, draft.providerKind],
  );
  const visionSuggestion = visionCandidates[0] ?? '';

  /**
   * Everything this provider said it offers.
   *
   * Read from the credential rather than from the test response, so it survives
   * a re-render and is available to both pickers.
   */
  const discoveredModels = useMemo(
    () => providers.find((p) => p.provider === draft.providerKind)?.availableModels ?? [],
    [providers, draft.providerKind],
  );

  const existing = useMemo(
    () => providers.find((p) => p.provider === draft.providerKind && p.enabled) ?? null,
    [providers, draft.providerKind],
  );
  useEffect(() => setResult(null), [draft.providerKind]);

  const connect = async () => {
    if (!agentId) return;
    setBusy(true);
    setResult(null);
    try {
      const credential =
        existing ??
        (await post<ProviderCredential>('/api/providers', {
          provider: draft.providerKind,
          label: spec.label,
          apiKey: draft.apiKey.trim() || null,
          baseUrl: draft.baseUrl.trim() || null,
        }));
      onProvider(credential.id);
      // Before the test, so the "already connected" lookup and the model lists
      // both see this credential on the next render.
      onProvidersChanged();

      const test = await post<{ ok: boolean; detail: string; provider: ProviderCredential }>(
        `/api/providers/${credential.id}/test`,
        {},
      );
      if (!test.ok) {
        setResult({ ok: false, detail: test.detail });
        return;
      }
      // The provider has just told us what it offers. Re-read it so the model
      // pickers below have something to show.
      onProvidersChanged();

      /*
        A working key is not a working agent.

        These are two states and the screen used to report only the first:
        "Connected. DeepSeek answered with 3 models." was shown whether or not a
        primary model had been chosen, and DeepSeek returns no default, so the
        usual outcome was a valid credential, no model, and a success message.
        Two steps later the character builder failed on a model that was never
        set, contradicting this screen.
      */
      const model = draft.model.trim() || test.provider.defaultModel || '';
      if (!model) {
        setResult({
          ok: true,
          detail: `${test.detail} Now choose the model it should think with.`,
          needsModel: true,
        });
        return;
      }

      set({ model });
      // Written to the primary role. Classification, critic, and voice models
      // are Advanced concerns and fall back to this one.
      await saveModel(agentId, { role: 'primary', providerCredentialId: credential.id, model });
      setResult({ ok: true, detail: `${test.detail} Primary model set to ${model}.` });

      /*
        The vision model, set here or not at all.

        Most mentions worth answering are about a picture -- a chart, a
        screenshot, a receipt -- and an agent without this role reads them as an
        admitted gap: "I can't see the image". That is honest and it is a bad
        answer, and there was no point in the setup where anybody was told the
        choice existed. It became something you discovered after the agent had
        already replied badly in public.

        Offered rather than forced: it is a second model and it costs money per
        image, so somebody may genuinely not want one. What must not happen is
        not being asked.
      */
      const vision = draft.visionModel.trim();
      if (vision) {
        await saveModel(agentId, {
          role: 'vision',
          providerCredentialId: credential.id,
          model: vision,
          // Reasoning tokens are charged against the same ceiling as the answer,
          // so a limit chosen for two sentences is spent before the answer starts.
          parameters: { maxTokens: 1500 },
        });
      }
    } catch (e) {
      setResult({ ok: false, detail: e instanceof ApiError ? e.message : 'That provider could not be reached.' });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-6">
      <Field label="Which AI is behind this agent?">
        <ChoiceGroup label="Which AI is behind this agent?" className="grid gap-2 sm:grid-cols-2">
          {PROVIDERS.map((option) => (
            <ChoiceOption
              key={option.kind}
              selected={draft.providerKind === option.kind}
              onSelect={() => set({ providerKind: option.kind })}
              className={`rounded-lg border px-3.5 py-3 text-left transition-colors ${
                draft.providerKind === option.kind
                  ? 'border-signal-calm/60 bg-signal-calm/[0.07] text-bone'
                  : 'border-ink-line text-bone-dim hover:border-bone-faint'
              }`}
            >
              <span className="block text-sm">{option.label}</span>
              {option.hint && <span className="mt-1 block text-[11px] text-bone-faint">{option.hint}</span>}
            </ChoiceOption>
          ))}
        </ChoiceGroup>
      </Field>

      {spec.needsKey && !existing && (
        <Field label="API key" htmlFor="apikey" hint="Sealed on this machine and never shown again, in logs or anywhere else.">
          <input
            id="apikey"
            type="password"
            className="field font-mono text-[13px]"
            value={draft.apiKey}
            onChange={(e) => set({ apiKey: e.target.value })}
            placeholder="sk-..."
          />
        </Field>
      )}
      {existing && (
        <p className="rounded-lg border border-ink-line px-3.5 py-3 text-[12px] text-bone-faint">
          Using the {spec.label} key already saved in Settings.
        </p>
      )}
      {!spec.needsKey && (
        <Field label="Where is it running?" htmlFor="baseurl" hint="Leave blank for the default local address.">
          <input
            id="baseurl"
            className="field font-mono text-[13px]"
            value={draft.baseUrl}
            onChange={(e) => set({ baseUrl: e.target.value })}
            placeholder="http://127.0.0.1:11434"
          />
        </Field>
      )}

      {/*
        The models the provider actually returned.

        This screen used to announce "answered with 3 models" and then offer a
        free-text box with an Anthropic model id as its placeholder, whichever
        provider was selected. It is the shared chooser now: a list when the
        provider has offered one, a box when it has not, and the same escape on
        both -- a model released this morning is in no /models response yet, and
        typing one has to stay possible.
      */}
      <ModelChooser
        id="model"
        label="Model"
        models={discoveredModels}
        value={draft.model}
        onChange={(model) => set({ model })}
        providerName={spec.label}
        hint={
          discoveredModels.length > 0
            ? undefined
            : 'The model it thinks with. Connect above to see what this provider offers.'
        }
      />

      <ModelChooser
        id="visionModel"
        label="Model for reading images"
        models={visionCandidates}
        value={draft.visionModel}
        onChange={(visionModel) => set({ visionModel })}
        providerName={spec.label}
        placeholder={visionSuggestion || 'leave blank if you do not want one'}
        hint="Most questions worth answering are about a picture. Without one, the agent says it cannot see them."
      />

      <button type="button" className="btn-ghost" onClick={() => void connect()} disabled={busy}>
        {busy ? <Spinner /> : <Sparkles className="h-4 w-4" aria-hidden />}
        Test and connect
      </button>

      {result && (
        <div
          className={`rounded-lg border px-3.5 py-3 text-sm ${
            result.ok ? 'border-signal-live/40 bg-signal-live/[0.06] text-bone' : 'border-signal-fail/40 bg-signal-fail/[0.06] text-bone'
          }`}
        >
          {result.ok ? `Connected. ${result.detail}` : result.detail}
        </div>
      )}
      {providerId && !result && <p className="text-[12px] text-bone-faint">Provider saved.</p>}
    </div>
  );
}

/**
 * One line of the review summary.
 *
 * `verbatim` turns off the capitalisation the prose rows rely on. A model id
 * and a handle are identifiers: `deepseek-v4-pro` shown as `Deepseek-V4-Pro`
 * is not the string the provider answers to, and presenting it as though it
 * were is how somebody copies it into a config file that then fails.
 */
function Row({ label, value, verbatim }: { label: string; value: string; verbatim?: boolean }) {
  return (
    <div className="flex items-baseline justify-between gap-6 px-4 py-3">
      <dt className="font-mono text-[10px] uppercase tracking-[0.16em] text-bone-faint">{label}</dt>
      <dd className={`text-right text-sm text-bone-dim ${verbatim ? 'font-mono text-[12px]' : 'capitalize'}`}>
        {value}
      </dd>
    </div>
  );
}
