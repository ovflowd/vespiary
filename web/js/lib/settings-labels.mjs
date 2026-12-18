import { PROVIDERS } from './constants.mjs';

/**
 * Extra explanations for settings whose meaning is not obvious from the name
 * (keyed by dotted path).
 */
export const HINTS = /** @type {Record<string, string>} */ ({
  'instance.publicUrl':
    "The dashboard's public address; used in invite links and chat messages.",
  'instance.timezone':
    'IANA time zone for the daily brief and dates in chat, e.g. Europe/Berlin.',
  'orchestrator.account':
    'Account id to run the orchestrator with; empty picks one automatically.',
  'orchestrator.promptAppend':
    'Your own instructions, appended to the built-in orchestrator prompt.',
  'orchestrator.statusLine':
    "Vespiary's status line in the orchestrator's Claude Code session (records usage windows); off keeps your own.",
  'orchestrator.guard.nudgeAfterIdleSec':
    'Idle this long with pending work → the orchestrator is nudged.',
  'orchestrator.guard.restartAfterIdleSec':
    'Still idle this long → it is restarted with --continue.',
  'orchestrator.guard.heartbeatAfterMin':
    'Minutes of silence after which humans get a heartbeat message.',
  'swarm.maxConcurrentJobs':
    'Per node; a node can override it with its own capacity.',
  'swarm.review.provider':
    'Provider for adversarial review jobs; empty uses the swarm provider.',
  'swarm.review.maxRounds':
    'Review rounds before the orchestrator must decide.',
  'dashboard.rpId':
    'Passkey relying-party id (a host name). Changing it invalidates existing passkeys.',
  'dashboard.origins':
    'Every origin the dashboard is opened from, e.g. https://vespiary.example.com. Empty: loopback only.',
  'dashboard.sessionTtlHours': 'Sessions expire after this long without use.',
  'messaging.progress.dailyBrief':
    'HH:MM in the instance time zone; empty turns the daily brief off.',
  'messaging.approvals.inDm':
    'Also accept approval replies in direct messages, not only in the group.',
  'messaging.attachments.maxBytes': 'Larger attachments are refused.',
  'messaging.rateLimit.perHour': 'Outgoing messages per hour per channel.',
  'executor.launcher':
    'systemd runs jobs as transient user units (cgroup accounting, survive restarts).',
  'security.gate.extraAsk':
    'Extra command patterns that need a human approval.',
  'security.gate.extraDeny': 'Extra command patterns that are always refused.',
  'janitor.worktreeIdleHours':
    'Idle worktrees are removed after these many hours (normal, low disk, critical disk).',
  'runners.manifest':
    'The file `vespiary install runners` writes as root: slot users, uids and health ports.',
  'runners.approval.windowMin':
    'Jobs the orchestrator queues while a runner request is open, or this long after one changed, wait for approval.',
  'runners.approval.timeoutSec':
    'An unanswered approval of a held job cancels the job after this long.',
  'runners.codex.enabled':
    'Experimental Codex remote control: one ChatGPT login per instance, not a pool. Off stops every Codex instance.',
  'runners.codex.manifest':
    'The file `vespiary install runners --kind codex` writes as root.',
});

/** Fields edited on their own pages rather than in the generic form. */
export const MANAGED_ELSEWHERE =
  /** @type {Record<string, { label: string, href: string }>} */ ({
    'messaging.channels': {
      label: 'Integrations → Chat',
      href: '#/integrations/chat',
    },
  });

const LABELS = /** @type {Record<string, string>} */ ({
  rpId: 'Relying party ID',
  rpName: 'Relying party name',
  inDm: 'Accept in direct messages',
  openai: 'OpenAI',
  whisperCpp: 'whisper.cpp',
  maxBytes: 'Max size',
  ...Object.fromEntries(
    PROVIDERS.map(provider => [provider.id, provider.label])
  ),
});

const WORDS = /** @type {Record<string, string>} */ ({
  Api: 'API',
  Url: 'URL',
  Id: 'ID',
  Sec: '(s)',
  Min: '(min)',
  Pct: '(%)',
  Mb: 'MB',
  Gb: 'GB',
  Dm: 'DM',
  Ttl: 'TTL',
});

/** Integer byte counts are edited in MiB. */
const MIB = 1024 * 1024;

/**
 * Label for a settings key or section name: `apiKey` → "API Key",
 * `diskPressurePct` → "Disk Pressure (%)".
 *
 * @param {string} key - A settings key or section name
 * @returns {string} Its label
 */
export const humanize = key =>
  LABELS[key] ??
  key
    .replaceAll(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/^./, first => first.toUpperCase())
    .replaceAll(
      /\b(Api|Url|Id|Sec|Min|Pct|Mb|Gb|Dm|Ttl)\b/g,
      word => WORDS[word] ?? word
    );

/** A byte count as the MiB text shown in its field, and back. */
export const mebibytes = {
  /**
   * The MiB text of a byte count.
   *
   * @param {number | null | undefined} value - Bytes
   * @returns {string} MiB with up to two decimals, empty when unset
   */
  show: value =>
    value === null || value === undefined
      ? ''
      : String(Math.round((value / MIB) * 100) / 100),
  /**
   * The byte count of a MiB text.
   *
   * @param {string} text - MiB as typed
   * @returns {number} Whole bytes
   */
  parse: text => Math.round(Number(text) * MIB),
};

/**
 * Whether a settings key holds a byte count.
 *
 * @param {string} name - The key
 * @returns {boolean} True for keys ending in `Bytes`
 */
export const isByteCount = name => name.endsWith('Bytes');
