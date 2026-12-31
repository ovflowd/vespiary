import type { ComponentChildren } from 'preact';

/** Whatever a component renders: htm output, text, arrays or nothing. */
export type Markup = ComponentChildren;

/** Visual tone of badges, notices and toasts. */
export type Tone = 'ok' | 'warn' | 'danger' | 'info' | 'neutral';

/** Tone of a notice: notices have no neutral tint. */
export type NoticeTone = Exclude<Tone, 'neutral'>;

/** Options every `api.*` call accepts. */
export interface RequestOptions {
  signal?: AbortSignal;
  headers?: Record<string, string>;
  keepalive?: boolean;
}

/** One event of the shared `/events` stream. */
export interface LiveEvent {
  /** Undefined on an event that is not stored. */
  id: number;
  at: number;
  type: string;
  nodeId: string;
  subject: { kind: string; id: string } | null;
  data: Record<string, any>;
  /** The log's level and category, which the stream adds. */
  level?: string;
  category?: string;
  /** An alert that someone who is no owner may dismiss. */
  dismissible?: boolean;
}

/**
 * A live stream, as `api.stream` opens it: what the dashboard uses of an
 * `EventSource`, which does not tell the `last` event id it got.
 */
export type LiveStream = Pick<
  EventSource,
  'addEventListener' | 'close' | 'readyState'
> & { last?: string };

/**
 * State of the `/events` stream: `offline` once it was refused or did not come
 * back at the first try.
 */
export type ConnectionState = 'connecting' | 'open' | 'offline';

/** What a timeline entry is about, which picks its icon and colour. */
export type TimelineKind =
  | 'merge'
  | 'queued'
  | 'started'
  | 'finished'
  | 'failed'
  | 'cancelled'
  | 'parked'
  | 'requeued'
  | 'node-down'
  | 'node-up'
  | 'approval-requested'
  | 'approval-approved'
  | 'approval-denied'
  | 'approval-closed'
  | 'request'
  | 'paused'
  | 'resumed'
  | 'security'
  | 'security-resolved'
  | 'other';

/** One of the events a timeline entry folds together. */
export interface TimelineStep {
  key: string | number;
  at: number;
  kind: TimelineKind;
  /** What happened, as the progression names it: `started`. */
  label: string;
  note?: string;
}

/** One entry of a `Timeline`. */
export interface TimelineEntry {
  /** Custom body in place of the standard event summary. */
  body?: Markup;
  key: string | number;
  /** When it happened; the latest step's time for a folded entry. */
  at: number;
  kind: TimelineKind;
  /** What happened (`Job failed`), or what the steps are of (`Job`). */
  label: string;
  /** What it happened to: a job's title, a request's subject. */
  text?: string;
  /** Rich content in place of the plain text when unlinked. */
  content?: Markup;
  /** Where `text` links to. */
  href?: string;
  /** More about it, such as why a job failed. */
  note?: string;
  /** The events it folds, oldest first; two or more show a progression. */
  steps?: TimelineStep[];
  /** Just arrived: it animates in. */
  fresh?: boolean;
}

/** How a doctor-style check went, worst first in a `ChecksList`. */
export type CheckStatus = 'fail' | 'warn' | 'info' | 'skip' | 'ok';

/** What a check's row offers to fix it: a command to copy, or a link. */
export type CheckAction = { command: string } | { href: string; label: string };

/** One row of a `ChecksList`. */
export interface CheckItem {
  key: string;
  status: CheckStatus;
  /** What was checked: `git identity`, `polkit rule`. */
  name: string;
  /** What the check found. */
  message: string;
  action?: CheckAction;
  href?: string;
  hint?: string;
  recheck?: () => Promise<void>;
}

/** GET /auth/state. */
/** What the signed-in caller may do, as `GET /auth/state` tells it. */
export interface Rights {
  /** Everything: an owner's passkey. */
  admin: boolean;
  /** The person actions they may take, as in chat. */
  actions: ('ask' | 'request' | 'approve' | 'queue')[];
  /**
   * The projects those actions are limited to, by id or name; null for all.
   * `GET /auth/state` names each project by both.
   */
  projects: string[] | null;
  /**
   * The groups those two add up. An action counts in the projects of its own
   * group. A server from before groups does not send them.
   */
  groups?: import('./lib/rights.mjs').HeldGroup[];
}

/** What a control needs: an admin, or a permission. */
export type Right = import('./lib/rights.mjs').RightName;

export interface AuthState {
  wizard?: {
    step: string | null;
    skipped: string[];
    completedAt: number | null;
    completedBy: string | null;
  };
  setup: { completed: boolean; codeActive: boolean };
  authenticated: boolean;
  user: {
    actor: string;
    via: string;
    role: string;
    roles?: string[];
    credentialId: string | null;
    /** The person a web session's passkey belongs to. */
    person: { id: string; name: string } | null;
    /** What the dashboard lets them do: their person's roles decide. */
    rights: Rights;
  } | null;
  session: { expiresAt: number } | null;
  instance: { name: string; rpName: string };
}

/** What `passkeySupportProblem` reads from the browser (a parameter so tests can fake it). */
export interface PasskeyScope {
  isSecureContext: boolean;
  location: Pick<Location, 'hostname' | 'port' | 'protocol'>;
  PublicKeyCredential?: unknown;
}

/** What registering a passkey may be authorized by. */
export interface PasskeyInput {
  label?: string;
  setupCode?: string;
  invite?: string;
  /** Whose passkey it is: a person's id or name, or the owner to add. */
  person?: string | { name: string; identities?: Record<string, string[]> };
}

/** POST /auth/register/verify. */
export interface RegisteredPasskey {
  passkey: {
    id: string;
    label: string;
    person: { id: string; name: string } | null;
  };
  signedIn: boolean;
}

/** A provider usage window (5-hour session, weekly) as a run reported it. */
export interface UsageWindow {
  kind: string;
  usedPercent: number | null;
  resetsAt: number | null;
  windowMinutes: number | null;
  observedAt: number;
}

/** A queued job that waits for one node, with the ways out. */
export interface WaitingJob {
  id: string;
  title: string;
  provider: string;
  node: { id: string; name: string };
  signedOut: boolean;
  /** Its work is saved only on that node. */
  bound: boolean;
  /** Another node could run it. */
  movable: boolean;
}

/** GET /status. */
export interface Status {
  redMain?: { project: string; name: string; branch: string; detail: string }[];
  held?: {
    total: number;
    reasons: Record<string, number>;
    until?: number;
    waiting?: WaitingJob[];
  };
  now: number;
  node: {
    id: string;
    name: string;
    mode: string;
    version: string;
    leader: boolean;
    draining: boolean;
  };
  orchestrator: {
    state: string;
    at: number | null;
    nodeId: string | null;
    usageWindows?: UsageWindow[];
    [key: string]: any;
  };
  jobs: Record<string, number>;
  requests: {
    open: number;
    waiting?: number;
    waitingForHuman?: number;
    behind?: number;
  };
  followups?: { person: number; agents: number };
  approvals: { pending: number; staleDecisions?: number };
  memories?: { pending: number };
  usage: { today: Record<string, number> };
  nodes: { total: number; draining: number; list: any[] };
  /** Whether the dashboard chat is on, and the caller may attach files. */
  chat?: { enabled: boolean; files: boolean };
}

/** One settings section as GET /settings/:section returns it. */
export interface SettingsEntry {
  section: string;
  value: any;
  version: number;
  updatedAt: number | null;
  updatedBy: string | null;
}

/** A credential kind a provider account can use. */
export type AuthKind = 'api_key' | 'oauth_token' | 'cli_login';

/** An agent CLI the dashboard knows, with how to get each kind of credential. */
export interface ProviderInfo {
  id: string;
  label: string;
  site: string;
  auth: Partial<Record<AuthKind, string>>;
  createKeyUrl?: string;
}

/** A chat platform the dashboard can set up. */
export interface PlatformInfo {
  id: string;
  label: string;
  /** What a group id looks like on this platform. */
  groupHint: string;
  /** Links by pairing a phone (WhatsApp) instead of with a token. */
  pairs: boolean;
  /** Values stored as encrypted secrets. */
  secrets: { key: string; label: string; placeholder: string }[];
  /** Guided setup, in order. */
  steps: string[];
}

/** Something a chat channel's card can do. */
export type ChannelAction =
  | 'enable'
  | 'connect'
  | 'pair'
  | 'groups'
  | 'test'
  | 'edit'
  | 'disconnect'
  | 'unlink';

/** A button on a chat channel's card. */
export interface ChannelButton {
  action: ChannelAction;
  label: string;
}

/** What a chat channel's card offers in the channel's current state. */
export interface ChannelActions {
  /** The one step that gets the channel working, as the primary button. */
  next: ChannelButton | null;
  /** What that step does, shown instead of the channel's status detail. */
  hint: string | null;
  /** The other actions that apply. */
  more: ChannelButton[];
}

/** A toast notification. */
export interface Toast {
  undo?: () => Promise<void>;
  id: number;
  kind: 'info' | 'ok' | 'danger';
  text: string;
}

/** What `useResource` returns. */
export interface Resource<T> {
  data: T | undefined;
  error: Error | null;
  /** True only until the first answer; later refreshes keep showing the old data. */
  loading: boolean;
  reload: () => Promise<void>;
}

/** When `useResource` reloads besides a change of its dependencies. */
export interface ResourceOptions {
  /** Live event patterns that trigger a (debounced) reload. */
  events?: string[];
  /** A hidden tab reloads once it is shown again, not on every event. */
  whenShown?: boolean;
  intervalMs?: number;
  debounceMs?: number;
}

/** What `useSubmit` returns. */
export interface Submission {
  busy: boolean;
  /** Inline errors by dotted field path, from an E_INVALID answer. */
  errors: Record<string, string>;
  error: string | null;
  onSubmit: (event: SubmitEvent) => Promise<void>;
  /** Runs a non-submit action under the same pending guard as a submit. */
  run: (action: () => Promise<unknown>) => Promise<void>;
}

/** What `confirmAction` asks. */
export interface ConfirmOptions {
  dismissLabel?: string;
  checkbox?: string;
  title: string;
  body?: Markup;
  bulk?: import('./components/bulk-confirmation.d.ts').BulkReview;
  confirmLabel?: string;
  danger?: boolean;
  /** The user must type this text to confirm (destructive actions). */
  typed?: string;
}

/** A pending `confirmAction`, as the confirmation dialog renders it. */
export interface ConfirmRequest extends ConfirmOptions {
  resolve: (ok: boolean) => void;
}

/** An entry of the sidebar navigation. */
export interface NavItem {
  path: string;
  label: string;
  icon: string;
  group: string;
  count?: (status: Status) => number;
  /** What it counts, for one and for more, such as "job" and "jobs". */
  counted?: [one: string, many?: string];
}

/** A column header of a data table. */
export type Column =
  | string
  | {
      label: Markup;
      class?: string;
      hidden?: boolean;
      sort?: 'ascending' | 'descending';
    };

/** One line of a line chart. */
export interface Series {
  label: string;
  values: (number | null)[];
}

/** Host metrics of one node, read from `nodes.stats`. */
export interface NodeMetrics {
  at: number | null;
  cpuPct: number | null;
  cores: number | null;
  memUsed: number | null;
  memTotal: number | null;
  memPct: number | null;
  diskUsed: number | null;
  diskTotal: number | null;
  diskPct: number | null;
  diskMount: string | null;
  load: (number | null)[];
  tempC: number | null;
  uptimeSec: number | null;
  delayMs: number | null;
  delayMaxMs: number | null;
}

/** One part of a dashboard chat message, by reference: never markup. */
export interface ChatPart {
  type: 'image' | 'file' | 'approval' | 'request';
  uploadId?: string;
  name?: string;
  mime?: string;
  size?: number;
  ref?: string;
  requestId?: string;
}

/** A message of the signed-in person's chat with the orchestrator. */
export interface ChatMessage {
  id: number;
  /** `in` from the person, `out` from Vespiary. */
  direction: 'in' | 'out';
  kind: 'text' | 'progress' | 'approval' | 'notice';
  text: string;
  parts: ChatPart[];
  requestId: string | null;
  /** When the orchestrator got the person's message. */
  receivedAt: number | null;
  createdAt: number;
}

/** The answer the chat still waits for, and why it is late. */
export interface ChatWait {
  requestId: string;
  since: number;
  /** Whether the orchestrator got the message, not just Vespiary. */
  delivered: boolean;
  /** Null while the answer is not late. */
  cause:
    | 'stopped'
    | 'login'
    | 'setup'
    | 'failed'
    | 'prompt'
    | 'limit'
    | 'stale'
    | 'busy'
    | 'owner'
    | null;
}

/** A chat command the person may run, for the composer's suggestions. */
export interface ChatCommand {
  name: string;
  usage: string;
  help: string;
}

/** A file attached in the composer. */
export interface ChatFile {
  snippet?: string;
  key: number;
  name: string;
  state: 'uploading' | 'ready' | 'failed';
  upload?: {
    id: string;
    kind: string;
    name: string;
    mime: string;
    size: number;
  };
  error?: string;
  controller?: AbortController;
}
