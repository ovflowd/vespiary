import { PROVIDERS } from './constants.mjs';
import { sentenceCase } from './format.mjs';

/**
 * Extra explanations for settings whose meaning is not obvious from the name
 * (keyed by dotted path).
 */
export const HINTS = /** @type {Record<string, string>} */ ({
  'providers.grok.allowRules':
    'Add one Grok Build rule at a time. Bash(cargo test) allows that prefix across all projects, including reviews.',
  'landing.minApprovals':
    'Different people who have to approve the same tested commit.',
  'landing.countOwnApprovals':
    'Off: whoever queued or wrote the work does not approve it, unless nobody else can.',
  'landing.orchestratorApproves':
    'Reviewed work lands without a person once GitHub’s required checks pass. No effect if 2 or more approvals are needed, or if the branch requires no checks. Another job on this machine can influence this review.',
  'mergeQueue.checks':
    'One executable and its arguments per check. For Vespiary try npm test, npm run lint and npm run typecheck.',
  'mergeQueue.firstFixModel':
    'Enter provider:model for one fresh attempt when job checks fail. Leave empty to use the job’s own model.',
  'mergeQueue.jobChecks':
    'Jobs run these instead, but only if their work can land through this queue alone. The queue always runs its own checks. Leave it empty to run those in jobs too.',
  'mergeQueue.baseBranches':
    'Leave empty for the project’s default branch. Reviewed work goes to the first one.',
  'mergeQueue.approvalMode':
    'Approve every landing, once per window (Standing), or until revoked (Automatic). Save first, then activate with an owner passkey.',
  'mergeQueue.requiredChecks':
    'Enter exact GitHub check or status names, one at a time. These are additional checks. Both grants always require GitHub branch protection or ruleset checks.',
  'mergeQueue.localRepairModel':
    'Off when empty. Enter ollama:model or mlx:model to have it try a conflict first. While Review each repair is on, a local model is skipped, because Vespiary cannot tell which model it is.',
  'mergeQueue.parkStoppedConflicts':
    'Off, the queue starts one fix job by itself when it cannot repair a conflict. The fix gets its own review.',
  'mergeQueue.batchSize':
    'Entries that share one run of the checks and land together. 1 turns batches off.',
  'mergeQueue.batchWaitSeconds':
    'How long the first entry waits for others before its checks start.',
  'mergeQueue.gateRepairAttempts':
    'If checks fail, an agent repairs the change and a reviewer has to approve the new commit. 0 turns this off.',
  'mergeQueue.mergeMethod':
    'Rebase for a fast-forward, squash into one commit or keep the job’s commits.',
  'mergeQueue.failedRetentionHours':
    '0 keeps failed work until someone retries or removes it.',
  'mergeQueue.historyDays':
    'Finished entries then leave the queue. The audit log keeps their events.',
  'mergeQueue.queueReviewedWork':
    'Work that review autopilot approves joins unless you turn this off for the project or its review settings keep it out.',
  'gitPolicy.deleteMerged':
    'Delete GitHub job branches once their work is on the target branch.',
  'gitPolicy.ownershipMaxAgeMinutes':
    'After a longer gap Vespiary no longer assumes it saw every change to the branch. Cleanup goes on either way.',
  'gitPolicy.retentionDays': '0 keeps them all.',
  'gitPolicy.delivery':
    'Pull requests need a GitHub, GitLab or Gitea account. For the merge queue you only get an alert: add the reviewed jobs there yourself.',
  'gitPolicy.pullRequest.autoMerge':
    'Saved for later. Vespiary does not merge by itself yet.',
  'gitPolicy.preMerge': 'Saved for later. Vespiary does not run these yet.',
  'gitPolicy.postMerge': 'Saved for later. Vespiary does not run these yet.',
  'gitPolicy.prePush':
    'These commands run as the isolated agent user before Vespiary pushes.',
  'gitPolicy.repoPrePush': 'The hook runs as the isolated agent user.',
  'gitPolicy.hookNetwork':
    'For the commands before a push and the repository’s hook. A command with its own “Network access” keeps that. A satellite’s own setting limits it too.',
  'gitPolicy.hookHosts':
    'Exact host names, for “Listed hosts only”. Only programs that use the HTTP proxy reach them.',
  'instance.publicUrl':
    "The dashboard's public address, used in invite links and chat messages.",
  'instance.gitLinkApps':
    'Client ids of the OAuth applications people sign in through to link their accounts, by host, like git.example.com=abc123. Gitea needs one that nothing else uses.',
  'instance.issueBase':
    'What #123 in a chat message links to, like https://github.com/org/repo/issues/.',
  'instance.timezone':
    'IANA time zone for the daily brief and dates in chat, like Europe/Berlin.',
  'orchestrator.account':
    'Account id to run the orchestrator with. Leave empty to pick one automatically.',
  'orchestrator.promptAppend':
    'Your own instructions, appended to the built-in orchestrator prompt.',
  'orchestrator.statusLine':
    "Shows Vespiary's status line, which records usage windows, in the orchestrator's Claude Code session. Turn it off to keep your own.",
  'orchestrator.guard.nudgeAfterIdleSec':
    'Nudge the orchestrator when it is idle this long with pending work.',
  'orchestrator.guard.restartAfterIdleSec':
    'Restart the orchestrator with --continue when it stays idle this long.',
  'orchestrator.guard.heartbeatAfterMin':
    'Send people a heartbeat message after this many minutes of silence.',
  'swarm.fallbacks':
    'Try in order when no account is available. Enter a provider or provider:model, such as ollama:qwen3:8b.',
  'providers.claude.defaultEffort':
    'For runs that name no effort. None leaves it to Claude Code.',
  'providers.codex.defaultEffort':
    'For runs that name no effort. None leaves it to Codex.',
  ...Object.fromEntries(
    PROVIDERS.map(({ id }) => [
      `providers.${id}.preferredModels`,
      'The first model is the default where none is chosen. Remove and add again to move a model to the end.',
    ])
  ),
  'swarm.memoryTokens':
    'How much of the matching memories a job or a direct message gets. 0 sends none.',
  'swarm.maxAttempts': 'A job that still fails after these is parked.',
  'swarm.defaultMode':
    'A job that writes gets its own worktree on a branch. A job can ask for the other mode.',
  'swarm.jobTimeoutMin': 'A job that runs longer is stopped and fails.',
  'swarm.stallTimeoutMin':
    'A job that writes no output and uses no processor time for this long is stopped and tried again. 0 never stops one for that.',
  'swarm.review.softLimit':
    'If blockers are left after this round, an independent agent looks at them.',
  'swarm.review.autoShipWhenTriaged':
    'What is left becomes follow-ups. When this is off, an owner decides.',
  'swarm.maxConcurrentJobs':
    "Per node. A node's gear on the Nodes page can set another.",
  'swarm.review.paused':
    'Pause all review loops, including projects with their own review settings.',
  'swarm.review.provider':
    'Provider for read-only review jobs. Leave empty to use the swarm provider.',
  'swarm.review.maxRounds': 'Initial review round limit (1–20).',
  'swarm.review.autoExtend':
    'Vespiary asks only when the fixes get nowhere or the most rounds are used. Off asks at every limit.',
  'swarm.review.autoExtendRounds':
    'Extra rounds per automatic extension (1–8).',
  'swarm.review.maxTotalRounds':
    'Maximum rounds without owner approval (1–20).',
  'swarm.review.autoCleanUp':
    'Once a day per project, one job checks up to 20 open follow-ups and fixes what is left. It uses your provider’s usage.',
  'dashboard.rpId':
    'Passkey relying-party id (a host name). Changing it invalidates existing passkeys.',
  'dashboard.origins':
    'Every origin the dashboard is opened from, like https://vespiary.example.com. Leave empty for loopback only.',
  'dashboard.sessionTtlHours': 'Sessions expire after this long without use.',
  'dashboard.confirmationMinutes':
    'One passkey confirmation covers every sensitive action in that browser this long, at most 60. Longer means a taken-over or unattended session can act longer.',
  'messaging.approvals.timeoutSec':
    'An approval nobody answers in time counts as no.',
  'messaging.progress.dailyBrief':
    'HH:MM in the instance time zone. Under Needs attention only, the overview also needs a Daily brief rule. Leave empty to turn it off and keep daily digests at 11:00.',
  'messaging.approvals.inDm':
    'Approvals arrive as direct messages. When this is off, answer them in the group or on the Approvals page.',
  'messaging.approvals.inDmKinds':
    'A no counts for every kind. What is left out can still be approved in the group or on the Approvals page.',
  'messaging.attachments.maxBytes': 'Larger attachments are refused.',
  'messaging.rateLimit.perHour': 'Outgoing messages per hour per channel.',
  'messaging.web.enabled':
    "The dashboard's own chat, opened with the chat button or Ctrl+Shift+.",
  'messaging.web.retentionDays':
    'Older dashboard chat messages and their files are deleted.',
  'executor.launcher':
    'With systemd, Vespiary can limit and measure each job, and jobs survive a restart.',
  'executor.limits.memoryMax': 'A size such as 6G. Leave empty for no limit.',
  'executor.limits.cpuQuota':
    'The node caps project and job requests at this value. Leave blank for no configured ceiling.',
  'executor.limits.cpuCores':
    'Defaults to the maximum. With 2 cores, node --test may run one file at a time.',
  'security.gitHostAllowList': 'Exact host names or address ranges.',
  'security.gate.extraAsk': 'Extra command patterns that need an approval.',
  'security.gate.extraDeny': 'Extra command patterns that are always refused.',
  'janitor.worktreeIdleHours':
    'Hours before an idle worktree is removed, one value each for normal, low and critical disk space.',
  'janitor.memoryUnusedDays':
    'Shared and project memories no job or chat received for this many days are archived, once 20 jobs started that could have used them. Pinned ones stay.',
  'runners.manifest':
    'The file `vespiary install runners` writes as root: slot users, uids and health ports.',
  'runners.approval.windowMin':
    'Jobs the orchestrator queues while a runner request is open, or this long after one changed, wait for approval.',
  'runners.approval.timeoutSec':
    'An unanswered approval of a held job cancels the job after this long.',
  'runners.codex.enabled':
    'Experimental Codex remote control. Each instance uses one ChatGPT login, not a pool. Turn it off to stop every Codex instance.',
  'runners.codex.manifest':
    'The file `vespiary install runners --kind codex` writes as root.',
  'updates.advisories':
    'This node only: it sends its installed package names and versions, and its OS release, to api.osv.dev, and reads Node.js advisories from GitHub. Each satellite has its own setting (`vespiary config set updates.advisories false` on it). Updates → Security only names the nodes that do not look up.',
  'cluster.tunnel.pingSec':
    'Primary: how often it pings each satellite (at most 20 s, which older satellites need). A satellite that misses one is dropped at the next. A longer interval reaches each satellite when it reconnects.',
  'cluster.tunnel.callTimeoutSec':
    'Primary: how long a call to a satellite waits for its answer, reconnects included, unless the call sets its own.',
  'cluster.tunnel.graceSec':
    'Primary: how long a call waits for a dropped tunnel to come back before it fails.',
  'cluster.tunnel.silenceSec':
    "Satellite: reconnect after this long without a ping. Never under three of the primary's ping intervals (45 s at the default 15 s), so a lower value only counts with faster pings.",
  'cluster.tunnel.retryMinSec':
    'Satellite: the first wait before reconnecting, doubled after each failure.',
  'cluster.tunnel.retryMaxSec':
    'Satellite: the longest wait between reconnects.',
});

/** What each settings section holds, under its title. */
export const SECTION_DESCRIPTIONS = /** @type {Record<string, string>} */ ({
  mergeQueue:
    'How reviewed work lands, for every project that sets nothing else.',
  landing:
    'Who has to approve a landing, for every project that sets nothing else. Only an owner can loosen this, with their passkey.',
  instance: 'Name, public address and time zone.',
  orchestrator:
    'Which agent coordinates, how it runs, and when it is nudged or restarted.',
  swarm: 'Worker agents: provider, concurrency, retries and review.',
  providers:
    'For every account of a provider: CLI command, extra arguments and environment.',
  messaging:
    'For every chat channel: what reaches it, approvals, attachments, voice notes and rate limits.',
  dashboard: 'Passkeys, the addresses it is opened from and sessions.',
  executor: 'How jobs are launched and how their commits are authored.',
  gitPolicy: 'How work is delivered and landed, branch retention and hooks.',
  security: 'The command gate for agents.',
  janitor: 'Cleanup of worktrees, logs, events, samples and memories.',
  runners:
    'For every runner pool: health polling, alerts and approval of jobs after a runner request.',
  updates:
    "Security advisory lookups for this node's installed versions. Each satellite has its own setting.",
  cluster:
    'Set satellite tunnel timings for pings, call timeouts and reconnects. Members use the primary’s settings. Each satellite uses its own.',
});

/** The page of what a settings section applies to, linked after its description. */
export const SECTION_LINKS =
  /** @type {Record<string, { label: string, path: string }>} */ ({
    providers: { label: 'View agent accounts', path: '/integrations/agents' },
    messaging: { label: 'View chat channels', path: '/integrations/chat' },
    runners: { label: 'View runner pools', path: '/integrations/runners' },
    cluster: { label: 'View Tunnel', path: '/tunnel' },
  });

/** Fields with their own dedicated editor. */
export const MANAGED_ELSEWHERE =
  /** @type {Record<string, { label: string, href?: string }>} */ ({
    'swarm.memory': { label: 'Capacity' },
    'swarm.maxConcurrentJobs': { label: 'Capacity' },
    'messaging.channels': {
      label: 'Integrations → Chat',
      href: '#/integrations/chat',
    },
  });

const LABELS = /** @type {Record<string, string>} */ ({
  resizeToFitViewer: 'Resize to fit the viewer',
  defaultSize: 'Default size',
  providers: 'Agents',
  allowRules: 'Allowed commands',
  mergeQueue: 'Merge queue',
  ciRepair: 'CI repair',
  landing: 'Landing approvals',
  fallbackRows: 'Fallbacks',
  queueReviewedWork: 'Add reviewed work automatically',
  autoCleanUp: 'Clean up follow-ups automatically',
  waitForRequiredCI: 'Wait for required host CI checks',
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
 * Label for a settings key or section name: `apiKey` → "API key",
 * `diskPressurePct` → "Disk pressure (%)".
 *
 * @param {string} key - A settings key or section name
 * @returns {string} Its label
 */
export const humanize = key =>
  LABELS[key] ??
  key
    .replaceAll(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replaceAll(
      /\b[A-Z]?[a-z]+\b/g,
      word => WORDS[sentenceCase(word)] ?? word.toLowerCase()
    )
    .replace(/^./, first => first.toUpperCase());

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
