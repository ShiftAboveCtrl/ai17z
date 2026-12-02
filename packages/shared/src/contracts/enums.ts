import { z } from 'zod';

/** Build a zod enum from a readonly tuple, keeping the literal union type. */
function enumOf<const T extends readonly [string, ...string[]]>(values: T) {
  return { values, schema: z.enum(values) };
}

export const AGENT_STATES = ['DRAFT', 'ACTIVE', 'PAUSED', 'ERROR'] as const;
export const AgentState = enumOf(AGENT_STATES).schema;
export type AgentState = (typeof AGENT_STATES)[number];

/**
 * How the agent identity relates to a real entity. Drives disclosure behaviour in
 * the prompt engine and the validator. Deliberately explicit: the platform never
 * hard-codes "behave as a real person and never deny it" the way AI4CZ did.
 */
export const IDENTITY_KINDS = [
  'FICTIONAL',
  'INSPIRED_BY',
  'BRAND',
  'REAL_PERSON_AUTHORIZED',
  'DISCLOSED_AI',
] as const;
export const IdentityKind = enumOf(IDENTITY_KINDS).schema;
export type IdentityKind = (typeof IDENTITY_KINDS)[number];

export const DISCLOSURE_MODES = ['NONE', 'ON_REQUEST', 'ALWAYS'] as const;
export const DisclosureMode = enumOf(DISCLOSURE_MODES).schema;
export type DisclosureMode = (typeof DISCLOSURE_MODES)[number];

/**
 * What an agent is permitted to do on its own.
 *
 * OFF          nothing: no polling, no ingest, no work
 * MONITOR_ONLY events are recorded, but no job is created and nothing generates
 * MANUAL_ONLY  work happens only when a person triggers it
 * REVIEW_BEFORE_ACTION generates, then waits for a person before acting
 * AUTONOMOUS   acts within the policy limits
 */
export const AUTOMATION_MODES = [
  'OFF',
  'MONITOR_ONLY',
  'MANUAL_ONLY',
  'REVIEW_BEFORE_ACTION',
  'AUTONOMOUS',
] as const;
export const AutomationMode = enumOf(AUTOMATION_MODES).schema;
export type AutomationMode = (typeof AUTOMATION_MODES)[number];

export const CHANNELS = ['mock', 'x', 'farcaster', 'bluesky', 'threads', 'discord', 'telegram', 'slack', 'email', 'http'] as const;
export const ChannelId = enumOf(CHANNELS).schema;
export type ChannelId = (typeof CHANNELS)[number];

/**
 * Connecting an account is a conversation with a remote service that can stall
 * in several different places, and "CONNECTING" covered all of them. Each state
 * below is one a person can be told about and act on.
 */
export const ACCOUNT_STATUSES = [
  /** Nothing has been attempted, or the session was deliberately closed. */
  'DISCONNECTED',
  /** A browser is launching. Slow the first time; a profile has to be created. */
  'STARTING_BROWSER',
  /** The browser is up and the page has loaded, before anything is known. */
  'BROWSER_READY',
  /** A sign-in window is open and we are waiting for the person to finish. */
  'AWAITING_LOGIN',
  /** Credentials were accepted and the service is completing the sign-in. */
  'AUTHENTICATING',
  /**
   * The service is asking for something only the account owner can provide: a
   * CAPTCHA, a second factor, an emailed code, a hardware key, a lock review.
   * AI17Z stops here every time. It never answers one of these.
   */
  'CHALLENGE_REQUIRES_USER',
  'CONNECTED',
  /** Was connected, and the stored session has since stopped being accepted. */
  'SESSION_EXPIRED',
  /** No usable session, and no sign-in in progress. */
  'NEEDS_AUTH',
  /** A sign-in was started and nobody finished it in time. */
  'TIMEOUT',
  'ERROR',
] as const;
export const AccountStatus = enumOf(ACCOUNT_STATUSES).schema;
export type AccountStatus = (typeof ACCOUNT_STATUSES)[number];

/** States that mean a person has to do something before anything else happens. */
export const ACCOUNT_STATUSES_NEEDING_PERSON: readonly AccountStatus[] = [
  'CHALLENGE_REQUIRES_USER',
  'NEEDS_AUTH',
  'SESSION_EXPIRED',
  'TIMEOUT',
];

/** States that are a step in a sign-in already under way. */
export const ACCOUNT_STATUSES_IN_PROGRESS: readonly AccountStatus[] = [
  'STARTING_BROWSER',
  'BROWSER_READY',
  'AWAITING_LOGIN',
  'AUTHENTICATING',
];

/**
 * The subset the watcher polls.
 *
 * The first two are held by the OPEN_AUTH task while it is still launching and
 * navigating. Reading the page then races the navigation, and Playwright throws
 * rather than returning a half-loaded page — which the watcher took to mean the
 * window had been closed.
 */
export const ACCOUNT_STATUSES_WATCHABLE: readonly AccountStatus[] = ['AWAITING_LOGIN', 'AUTHENTICATING'];

/**
 * Which browser binary drives an account.
 *
 * Named after the browser rather than the arrangement. "Managed" and "real"
 * described how AI17Z related to the browser and said nothing about which
 * executable was running, which is the only thing anybody actually wants to
 * know. There is no path between these: asking for Google Chrome and getting
 * Chromium because Chrome was missing is a failure, not a fallback.
 */
export const BROWSER_ENGINES = [
  /** The installed Google Chrome. AI17Z starts it and attaches over CDP. */
  'GOOGLE_CHROME',
  /** The installed Microsoft Edge, same arrangement. */
  'MICROSOFT_EDGE',
  /** The Chromium that ships with Playwright. Never a substitute for Chrome. */
  'PLAYWRIGHT_CHROMIUM',
  /** A browser somebody else started, reached at a URL they supply. */
  'CUSTOM_CDP',
] as const;
export const BrowserEngine = enumOf(BROWSER_ENGINES).schema;
export type BrowserEngine = (typeof BROWSER_ENGINES)[number];

export const BROWSER_MODES = ['MANAGED', 'CDP'] as const;
export const BrowserMode = enumOf(BROWSER_MODES).schema;
export type BrowserMode = (typeof BROWSER_MODES)[number];

export const EVENT_TYPES = [
  'MENTION',
  'REPLY',
  'DIRECT_MESSAGE',
  'NEW_MESSAGE',
  'KEYWORD_MATCH',
  /**
   * Something posted by an account the owner explicitly told this agent to
   * follow.
   *
   * Not a kind of KEYWORD_MATCH, which is the whole point. A keyword match is
   * a stranger the agent came across, and every guard on that path exists to
   * stop an agent pestering strangers: a topic-match requirement, a days-long
   * per-author cooldown, a high value floor. All of them are right for a
   * stranger and wrong for the one account somebody named on purpose.
   *
   * Measured on a live installation. The owner added a watched account, the
   * agent replied to it twice, and the four-day stranger cooldown then locked
   * out the only account the owner had asked it to follow. Nine of that
   * account's posts were discovered, recorded, and produced no job and no
   * reason at all, because `tracked_account` emitted POST, POST was translated
   * to KEYWORD_MATCH, and from that moment owner intent was gone.
   *
   * Carrying it as its own type is what keeps the intent alive through
   * normalisation, persistence, attention, deliberation and the audit trail.
   * It is deliberately not a flag on the payload: a flag is something every
   * later reader has to remember to check, and the thing that went wrong here
   * is precisely that nothing checked.
   */
  'TARGET_ACCOUNT_ACTIVITY',
  'WEBHOOK',
  'SCHEDULED_TRIGGER',
  'MANUAL_TRIGGER',
] as const;
export const EventType = enumOf(EVENT_TYPES).schema;
export type EventType = (typeof EVENT_TYPES)[number];

/**
 * What a new account link is triggered by.
 *
 * MENTION alone was the default everywhere, and it is why an agent would answer
 * a stranger and then go silent the moment that stranger answered back. Two of
 * the four monitors exist solely to find replies -- `reply_search` runs
 * `to:@handle -from:@handle`, `own_threads` reads the agent's own threads -- and
 * both were finding them, recording them, and having ingest drop every one with
 * "not triggered by REPLY". Nineteen of twenty-three replies to this account
 * were discarded at that line.
 *
 * A reply to something the agent said is the most addressed message it will
 * ever receive. Whether to answer it is a judgement, and there is a whole
 * heuristic for that; not being allowed to consider it is not a judgement.
 */
export const DEFAULT_TRIGGER_EVENT_TYPES: readonly EventType[] = ['MENTION', 'REPLY'];

export const ACTION_TYPES = [
  'REPLY',
  'POST',
  'DIRECT_MESSAGE',
  'LIKE',
  /**
   * A plain repost of somebody else's post. Never a quote: quoting publishes an
   * opinion, and an action named REPOST must not be able to become one.
   */
  'REPOST',
  'REACT',
  'CALL_TOOL',
  'CALL_API',
  'NONE',
] as const;
export const ActionType = enumOf(ACTION_TYPES).schema;
export type ActionType = (typeof ACTION_TYPES)[number];

/**
 * What an agent is permitted to do through one account.
 *
 * A link used to carry a single action type, which conflated intent with
 * permission: the agent could only ever do the one thing, and nothing recorded
 * whether it was allowed to. Capabilities are the permission half. The action
 * capabilities share their names with ActionType deliberately, so there is no
 * translation table between "what it will try" and "what it may do".
 */
export const CAPABILITIES = [
  /** May ingest events from this account at all. */
  'READ',
  /** May run the model and produce a draft. Required even for a dry run. */
  'GENERATE',
  'REPLY',
  'POST',
  'DIRECT_MESSAGE',
  'LIKE',
  /**
   * May repost somebody else's post. Separate from LIKE because they are
   * different public acts: a like is private-ish approval, a repost puts the
   * post in front of this account's followers under its name.
   */
  'REPOST',
  'REACT',
  'CALL_TOOL',
  'CALL_API',
] as const;
export const Capability = enumOf(CAPABILITIES).schema;
export type Capability = (typeof CAPABILITIES)[number];

/** Capabilities that authorise executing an action, keyed by the action type. */
export const ACTION_CAPABILITIES = CAPABILITIES.filter(
  (c): c is Exclude<Capability, 'READ' | 'GENERATE'> => c !== 'READ' && c !== 'GENERATE',
);

/**
 * Job lifecycle. `*_ING` states are held under a worker lease; the recovery sweep
 * returns expired leases to the settled state that precedes them.
 */
export const JOB_STATUSES = [
  'RECEIVED',
  'CONTEXT_RESOLVING',
  'CONTEXT_RESOLVED',
  'MEMORY_RETRIEVING',
  'MEMORY_RESOLVED',
  'GENERATING',
  'GENERATED',
  'VALIDATING',
  'VALIDATED',
  'WAITING_FOR_APPROVAL',
  'EXECUTING',
  'EXECUTED',
  'DRY_RUN_COMPLETED',
  'RETRYABLE_FAILURE',
  'PERMANENT_FAILURE',
  'REVIEW_REQUIRED',
  'CANCELLED',
] as const;
export const JobStatus = enumOf(JOB_STATUSES).schema;
export type JobStatus = (typeof JOB_STATUSES)[number];

/** Settled states a worker may claim and advance. */
export const CLAIMABLE_JOB_STATUSES: readonly JobStatus[] = [
  'RECEIVED',
  'CONTEXT_RESOLVED',
  'MEMORY_RESOLVED',
  'GENERATED',
  'VALIDATED',
  'RETRYABLE_FAILURE',
];

export const IN_FLIGHT_JOB_STATUSES: readonly JobStatus[] = [
  'CONTEXT_RESOLVING',
  'MEMORY_RETRIEVING',
  'GENERATING',
  'VALIDATING',
  'EXECUTING',
];

export const TERMINAL_JOB_STATUSES: readonly JobStatus[] = [
  'EXECUTED',
  'DRY_RUN_COMPLETED',
  'PERMANENT_FAILURE',
  'CANCELLED',
];

/** States that need a human before anything else can happen. */
export const HUMAN_GATED_JOB_STATUSES: readonly JobStatus[] = ['WAITING_FOR_APPROVAL', 'REVIEW_REQUIRED'];

/** Maps an in-flight state back to the settled state a recovered job resumes from. */
export const IN_FLIGHT_RESUME: Readonly<Record<string, JobStatus>> = {
  CONTEXT_RESOLVING: 'RECEIVED',
  MEMORY_RETRIEVING: 'CONTEXT_RESOLVED',
  GENERATING: 'MEMORY_RESOLVED',
  VALIDATING: 'GENERATED',
  EXECUTING: 'VALIDATED',
};

export const ERROR_CLASSES = ['RETRYABLE', 'PERMANENT', 'REVIEW_REQUIRED'] as const;
export const ErrorClass = enumOf(ERROR_CLASSES).schema;
export type ErrorClass = (typeof ERROR_CLASSES)[number];

export const MEMORY_SCOPES = ['THREAD', 'USER', 'PERSONA', 'ACCOUNT', 'KNOWLEDGE', 'EPISODIC'] as const;
export const MemoryScope = enumOf(MEMORY_SCOPES).schema;
export type MemoryScope = (typeof MEMORY_SCOPES)[number];

export const MEMORY_TYPES = [
  'CONVERSATION_TURN',
  'FACT',
  'PREFERENCE',
  'COMMITMENT',
  'STYLE_EXAMPLE',
  'DOCUMENT',
  'SUMMARY',
  'EVENT_ARCHIVE',
] as const;
export const MemoryType = enumOf(MEMORY_TYPES).schema;
export type MemoryType = (typeof MEMORY_TYPES)[number];

export const PROVIDER_KINDS = [
  'openai',
  'anthropic',
  'openrouter',
  'deepseek',
  'xai',
  'google',
  'ollama',
  'openai_compatible',
  'mock',
  /** Animal mode: no key, no network, no opinions. See providers/animal.ts. */
  'animal',
] as const;
export const ProviderKind = enumOf(PROVIDER_KINDS).schema;
export type ProviderKind = (typeof PROVIDER_KINDS)[number];

export const MODEL_ROLES = [
  'primary',
  'fallback_1',
  'fallback_2',
  /** Cheap, fast, structured output. Intent, temperature, memory extraction. */
  'classifier',
  /** Reads images. Not every provider can, and the primary often cannot. */
  'vision',
  /** Turns audio into text, for video posts. */
  'transcription',
  /** Judges a candidate response. Deliberately allowed to be a cheaper model. */
  'critic',
  /** Rewrites a draft into the agent's voice. */
  'voice_rewrite',
  /**
   * Searches on the provider's own side, during the call, and answers with
   * citations. Separate from the primary because it is a different bill and a
   * different provider: only some can do it at all.
   */
  'research',
] as const;
export const ModelRole = enumOf(MODEL_ROLES).schema;
export type ModelRole = (typeof MODEL_ROLES)[number];

export const PIPELINE_NODE_KINDS = [
  'TRIGGER',
  'FILTER',
  'RESOLVE_CONTEXT',
  /** Understands images, quoted posts and links attached to the event. */
  'MEDIA_RESOLVE',
  /**
   * Looks up anything the answer depends on that a training set cannot hold.
   * Skipped for the ordinary reply, which is most of them.
   */
  'RESEARCH',
  /** Loads what the agent knows about the person it is replying to. */
  'RELATIONSHIP',
  /** Loads what the agent already believes about what is being discussed. */
  'STANCE',
  /** Decides whether this is worth answering at all. */
  'ENGAGEMENT_DECISION',
  /** Picks what kind of reply this should be, before generating one. */
  'INTENT',
  'RETRIEVE_MEMORY',
  'ASSEMBLE_PERSONA',
  'GENERATE',
  'VALIDATE',
  /** Makes the draft sound like this agent, whatever model wrote it. */
  'VOICE',
  /** Weighs voice, repetition and generic prose, and decides what to do. */
  'QUALITY_GATE',
  /** Checks a draft against positions the agent has already taken publicly. */
  'STANCE_CHECK',
  'CONDITION',
  'APPROVAL_GATE',
  'DELAY',
  'EXECUTE_ACTION',
  'MEMORY_WRITE',
  'PERSIST',
  'END',
] as const;
export const PipelineNodeKind = enumOf(PIPELINE_NODE_KINDS).schema;
export type PipelineNodeKind = (typeof PIPELINE_NODE_KINDS)[number];

/** Which outcome of a node an edge represents. */
export const PIPELINE_BRANCHES = [
  'next',
  'true',
  'false',
  'approved',
  'rejected',
  /** From ENGAGEMENT_DECISION: answer, stay silent, or ask a person. */
  'engage',
  'ignore',
  'review',
] as const;
export const PipelineBranch = enumOf(PIPELINE_BRANCHES).schema;
export type PipelineBranch = (typeof PIPELINE_BRANCHES)[number];

export const PROMPT_LAYER_KEYS = [
  'SYSTEM_RULES',
  'IDENTITY',
  'PERSONA_FACTS',
  'STYLE',
  'SAFETY_DISCLOSURE',
  'RETRIEVED_MEMORY',
  /** Who this person is to the agent, and what they have discussed. */
  'RELATIONSHIP',
  /** Positions already held, so the agent does not contradict itself. */
  'BELIEFS',
  /** What was attached to the post: images, the quoted post, links. */
  'MEDIA_CONTEXT',
  'IMMEDIATE_CONTEXT',
  'TOOLS',
  'TASK',
  'OUTPUT_CONTRACT',
] as const;
export const PromptLayerKey = enumOf(PROMPT_LAYER_KEYS).schema;
export type PromptLayerKey = (typeof PROMPT_LAYER_KEYS)[number];

export const TRACE_EVENT_TYPES = [
  'JOB_CREATED',
  'JOB_CLAIMED',
  'CONTEXT_RESOLVED',
  'MEMORY_SELECTED',
  'PROMPT_ASSEMBLED',
  'MODEL_REQUEST_STARTED',
  'MODEL_REQUEST_COMPLETED',
  'MODEL_REQUEST_FAILED',
  'VALIDATION_PASSED',
  'VALIDATION_FAILED',
  'APPROVAL_REQUESTED',
  'APPROVAL_DECIDED',
  'ACTION_STARTED',
  'TARGET_VERIFIED',
  'TARGET_VERIFICATION_FAILED',
  'ACTION_COMPLETED',
  'ACTION_FAILED',
  'ACTION_SKIPPED_DUPLICATE',
  /** Refused at the last gate, by the global pause. Not a failure of the job. */
  'ACTION_BLOCKED',
  'DRY_RUN_STOPPED',
  'MEMORY_WRITTEN',
  'JOB_RETRY_SCHEDULED',
  'JOB_FAILED_PERMANENT',
  'JOB_RECOVERED',
  'JOB_CANCELLED',
  'DIAGNOSTIC_CAPTURED',
  // Social intelligence stages. Each one is a decision worth being able to
  // inspect afterwards, which is why they are traced rather than only logged.
  'MEDIA_RESOLVED',
  /** Whether an original post benefits from an attachment, and why. */
  'POST_MEDIA_DECIDED',
  'RELATIONSHIP_LOADED',
  'STANCE_SELECTED',
  'STANCE_CONFLICT',
  'STANCE_REVISED',
  'ENGAGEMENT_DECIDED',
  'INTENT_SELECTED',
  'VOICE_COMPILED',
  'QUALITY_SCORED',
  'REPETITION_DETECTED',
  /** Something was looked up off-platform because the answer changes daily. */
  'RESEARCH_DONE',
  /**
   * The model asked for a capability, and this is what happened.
   *
   * Distinct from RESEARCH_DONE, which is the runtime deciding to look
   * something up before the prompt is assembled. This is the model choosing,
   * mid-answer, and it is traced for the same reason every other decision is:
   * an owner has to be able to see what their agent asked for and what it was
   * told, including when it was refused.
   */
  'CAPABILITY_USED',
  /**
   * What the model was shown, as distinct from what it used.
   *
   * "The agent did not look it up" has two causes with one symptom: the
   * capability was never offered, or it was offered and the model did not take
   * it. The first is a shortlisting problem, the second a prompt problem, and
   * they need different fixes. Ids and counts only: what the shortlist decided,
   * never any reasoning about it.
   */
  'CAPABILITY_OFFERED',
] as const;
export const TraceEventType = enumOf(TRACE_EVENT_TYPES).schema;
export type TraceEventType = (typeof TRACE_EVENT_TYPES)[number];

export const ACTION_STATUSES = ['PENDING', 'EXECUTING', 'EXECUTED', 'DRY_RUN', 'FAILED', 'SKIPPED_DUPLICATE'] as const;
export const ActionStatus = enumOf(ACTION_STATUSES).schema;
export type ActionStatus = (typeof ACTION_STATUSES)[number];

export const APPROVAL_STATUSES = ['PENDING', 'APPROVED', 'REJECTED'] as const;
export const ApprovalStatus = enumOf(APPROVAL_STATUSES).schema;
export type ApprovalStatus = (typeof APPROVAL_STATUSES)[number];

export const AVATAR_MODES = ['IMAGE', 'PORTRAIT_25D', 'MODEL_3D'] as const;
export const AvatarMode = enumOf(AVATAR_MODES).schema;
export type AvatarMode = (typeof AVATAR_MODES)[number];
