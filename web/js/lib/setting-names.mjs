import { humanize } from './settings-labels.mjs';

/** Settings every provider has. */
const PROVIDER_NAMES = /** @type {Record<string, string>} */ ({
  extraArgs: 'Extra arguments',
  env: 'Environment variables',
  command: 'Program',
  url: 'Server address',
  maxConcurrentJobs: 'Most jobs at once per node',
  via: 'Run with',
  allowRules: 'Allowed commands',
});

/** Settings a project can change for itself, in both policy sections. */
const POLICY_NAMES = /** @type {Record<string, string>} */ ({
  checks: 'Check commands',
  firstFixModel: 'First fix model',
  jobChecks: 'Shorter checks for jobs',
  baseBranches: 'Base branches',
  requiredChecks: 'Required GitHub checks',
  approvalMode: 'Approval needed',
  approvalHours: 'An approval lasts (hours)',
  requireSignature: 'Only signed commits',
  allowBaselineFailures: 'Accept checks that already fail on the target',
  waitForRequiredCI: 'Wait for the Git host’s required checks',
  queueReviewedWork: 'Add reviewed work automatically',
  conflicts: 'Repair conflicts automatically',
  regenerate: 'Generated files',
  repairModels: 'Models for repairs, in order',
  localRepairModel: 'Local model for simple conflicts',
  maxRepairAttempts: 'Most repair attempts',
  requireLightweightReview: 'Review each repair',
  autoLandAfterRepair: 'A standing approval covers repairs',
  mergeMethod: 'Merge method',
  pauseOnRedBase: 'Pause while the target fails its checks',
  requeueOnMovedBase: 'Try again when the target moves',
  maxRetries: 'Most retries',
  preparationConcurrency: 'Changes prepared at once',
  batchSize: 'Changes per batch',
  batchWaitSeconds: 'Wait to fill a batch (s)',
  gateRepairAttempts: 'Repair attempts for failed checks',
  staleDays: 'Retire approvals after (days)',
  failedRetentionHours: 'Retire failed work after (hours)',
  historyDays: 'Keep history for (days)',
  queueFixOnFailure: 'Queue a fix on failure',
  parkStoppedConflicts: 'Park stopped conflicts',
  delivery: 'Deliver work as',
  rules: 'Rules',
  fallback: 'If no rule matches',
  deleteMerged: 'Delete landed branches',
  ownershipMaxAgeMinutes: 'Longest gap between branch checks (min)',
  retentionDays: 'Keep landed branches for (days)',
  base: 'Target branch',
  draft: 'Open as a draft',
  template: 'Description',
  requiredReviewers: 'Reviewers by folder',
  autoMerge: 'Merge automatically',
  message: 'Commit message from',
  prePush: 'Before a push',
  preMerge: 'Before a merge',
  postMerge: 'After a merge',
  repoPrePush: 'Run the repository’s own pre-push hook',
  hookNetwork: 'Network for hooks',
  hookHosts: 'Hosts hooks may reach',
});

/** Names by dotted path, where the key alone does not say enough. */
const NAMES = /** @type {Record<string, string>} */ ({
  'landing.minApprovals': 'Approvals needed',
  'landing.countOwnApprovals': 'Approvals of people who had a part count',
  'landing.orchestratorApproves': 'Allow orchestrator to approve',
  'instance.publicUrl': 'Public address',
  'instance.timezone': 'Time zone',
  'instance.issueBase': 'Issue links lead to',
  'instance.gitLinkApps': 'Applications for linking Git accounts',
  'orchestrator.enabled': 'Run the orchestrator',
  'orchestrator.promptAppend': 'Your instructions',
  'orchestrator.statusLine': 'Vespiary’s status line',
  'orchestrator.routing': 'With several orchestrators, use',
  'orchestrator.guard.nudgeAfterIdleSec': 'Nudge when idle for (s)',
  'orchestrator.guard.nudgeCooldownSec': 'Time between nudges (s)',
  'orchestrator.guard.restartAfterIdleSec': 'Restart when idle for (s)',
  'orchestrator.guard.restartMinIntervalSec': 'Time between restarts (s)',
  'orchestrator.guard.heartbeatAfterMin': 'Heartbeat after (min)',
  'orchestrator.guard.usageLimitAlert': 'Alert at a usage limit',
  'swarm.mergeQueue.repair.models': 'Models for repairs, in order',
  'swarm.spawn': 'Follow-up jobs',
  'swarm.spawn.enabled': 'Let jobs queue related jobs',
  'swarm.spawn.requireApproval': 'Ask before they start',
  'swarm.spawn.parkOnFailure': 'Park the parent when one fails',
  'swarm.spawn.maxPerJob': 'Most per job',
  'swarm.spawn.maxDepth': 'Most generations',
  'swarm.spawn.maxPerProject': 'Most per project and day',
  'swarm.spawn.perMinute': 'Most per project and minute',
  'swarm.memoryTokens': 'Memories per job (tokens)',
  'swarm.maxConcurrentJobs': 'Most jobs at once',
  'swarm.maxAttempts': 'Attempts per job',
  'swarm.defaultMode': 'Jobs may',
  'swarm.jobTimeoutMin': 'Time limit per job (min)',
  'swarm.stallTimeoutMin': 'Stop a job that does nothing after (min)',
  'swarm.review.enabled': 'Review finished work',
  'swarm.review.paused': 'Pause all reviews',
  'swarm.review.maxRounds': 'Rounds per review',
  'swarm.review.autoExtend': 'Give more rounds without asking',
  'swarm.review.autoExtendRounds': 'Extra rounds at a time',
  'swarm.review.maxTotalRounds': 'Most rounds without an owner',
  'swarm.review.convergence': 'New findings in later rounds',
  'swarm.review.autoShipWhenTriaged': 'Approve when triage recommends it',
  'swarm.review.softLimit': 'Triage after round',
  'providers.claude.permissionMode': 'Permissions',
  'messaging.progress.level': 'Job updates',
  'messaging.progress.dailyBrief': 'Daily brief at',
  'messaging.approvals.timeoutSec': 'Time to answer (s)',
  'messaging.approvals.inDmKinds': 'Direct messages may approve',
  'messaging.approvals.reactions': 'Accept thumbs up or down',
  'messaging.attachments.types': 'File types',
  'messaging.voice.transcriber': 'Transcribe with',
  'messaging.voice.openai.baseUrl': 'Server address',
  'messaging.voice.whisperCpp.binary': 'Program',
  'messaging.voice.whisperCpp.model': 'Model file',
  'messaging.rateLimit.perHour': 'Messages per hour',
  'messaging.web': 'Dashboard chat',
  'messaging.web.retentionDays': 'Keep messages for (days)',
  'dashboard.liveActivityEvents': 'Live activity events',
  'dashboard.rpId': 'Passkey host name',
  'dashboard.rpName': 'Name in passkey prompts',
  'dashboard.origins': 'Addresses of the dashboard',
  'dashboard.paneStreamsPerPrincipal': 'Live consoles per person',
  'dashboard.paneStreamsTotal': 'Live consoles in total',
  'dashboard.sessionTtlHours': 'Sign out when unused for (hours)',
  'dashboard.confirmationMinutes': 'Ask for the passkey again after (min)',
  // Git policy's own group, not the section of the same key.
  'gitPolicy.landing': 'Landing',
  'gitPolicy.landing.baseBranches': 'Protected branches',
  'executor.launcher': 'Start jobs with',
  'executor.limits.memoryMax': 'Memory per job',
  'executor.limits.tasksMax': 'Processes and threads per job',
  'executor.limits.cpuQuota': 'Maximum CPU cores per job',
  'executor.limits.cpuCores': 'Default CPU cores per job',
  'executor.gitUser': 'Commit author',
  'executor.signing': 'Commit signing',
  'executor.signing.socket': 'Signer’s socket',
  'executor.signing.publicKey': 'Signer’s public key',
  'security.gitHostAllowList': 'Git hosts in your own network',
  'security.gate': 'Command gate',
  'security.gate.extraAsk': 'Also ask for',
  'security.gate.extraDeny': 'Also refuse',
  'janitor.worktreeIdleHours': 'Remove idle worktrees after (hours)',
  'janitor.logRetentionDays': 'Keep job logs for (days)',
  'janitor.nodeFilesRetentionDays': 'Keep files from nodes for (days)',
  'janitor.eventRetentionDays': 'Keep events for (days)',
  'janitor.eventMaxRows': 'Most events to keep',
  'janitor.sampleRetentionDays': 'Keep CPU and memory samples for (days)',
  'janitor.auditRetentionDays': 'Keep the audit log for (days)',
  'janitor.memoryUnusedDays': 'Archive unused memories after (days)',
  'janitor.diskPressurePct': 'Disk is filling up at (%)',
  'janitor.diskCriticalPct': 'Disk is critical at (%)',
  'janitor.minFreeGb': 'No jobs start below (GiB free)',
  'janitor.docker.enabled': 'Clean up Docker too',
  'janitor.docker.buildCacheMaxGb': 'Build cache to keep (GB)',
  'runners.manifest': 'Setup file',
  'runners.codex.manifest': 'Setup file',
  'runners.pollSec': 'Check every (s)',
  'runners.approval': 'Held jobs',
  'runners.approval.windowMin': 'Hold jobs after a request for (min)',
  'runners.approval.timeoutSec': 'Time to answer (s)',
  'runners.alerts.downAfterSec': 'When down for (s)',
  'runners.alerts.repeatMin': 'Again every (min)',
  'updates.cluster': 'Satellites',
  'updates.cluster.auto': 'Update satellites',
  'updates.cluster.window': 'Time of day (UTC)',
  'updates.advisories': 'Look up security advisories',
  'cluster.tunnel.pingSec': 'Ping every (s)',
  'cluster.tunnel.callTimeoutSec': 'Wait for an answer for (s)',
  'cluster.tunnel.graceSec': 'Wait for a reconnect for (s)',
  'cluster.tunnel.silenceSec': 'Reconnect after silence of (s)',
  'cluster.tunnel.retryMinSec': 'First wait before a retry (s)',
  'cluster.tunnel.retryMaxSec': 'Longest wait before a retry (s)',
});

/** What a stored choice does, by setting and then for any setting. */
const CHOICES = /** @type {Record<string, Record<string, string>>} */ ({
  'gitPolicy.hookNetwork': {
    none: 'No network',
    allowlist: 'Listed hosts only',
    all: 'All traffic',
  },
  'orchestrator.mode': {
    tmux: 'In a terminal you can open (tmux)',
    headless: 'In the background',
  },
  'messaging.approvals.inDmKinds': {
    commands: 'Commands',
    edits: 'Changes to protected files',
    requests: 'Agents’ own requests',
    tools: 'Tool calls',
    other: 'Landing work and everything else',
  },
  'orchestrator.routing': {
    'least-loaded': 'The one with the least work',
    'round-robin': 'Each in turn',
  },
  'swarm.review.convergence': {
    strict: 'Block when the reviewer says so',
    converge: 'Block only when serious',
  },
  'providers.grok.via': {
    auto: 'The Grok CLI if installed, else OpenCode',
    cli: 'The Grok CLI',
  },
  'messaging.voice.transcriber': {
    none: 'Nothing',
    openai: 'OpenAI or a compatible server',
    whisperCpp: 'whisper.cpp on this machine',
  },
  'executor.launcher': {
    auto: 'systemd if available',
    systemd: 'systemd',
    detached: 'A plain process',
  },
  'updates.cluster.auto': {
    off: 'By hand',
    'after-primary': 'After the primary',
  },
});
const ANY_CHOICES = /** @type {Record<string, string>} */ ({
  rw: 'Read and write',
  ro: 'Only read',
  'read-only': 'Only read',
  'workspace-write': 'Write in the worktree',
  'danger-full-access': 'Everything (dangerous)',
  acceptEdits: 'Accept edits',
  dontAsk: 'Never ask',
  bypassPermissions: 'Skip all checks (dangerous)',
  branch: 'A branch',
  'pull-request': 'A pull request',
  'merge-queue': 'An entry in the merge queue',
  rules: 'What the rules below say',
  'ff-only': 'Fast-forward only',
  rebase: 'Rebase',
  squash: 'Squash into one commit',
  merge: 'Merge commit',
  keep: 'Keep the commits',
  job: 'The job',
  file: 'A message file',
  pr: 'The pull request',
  'per-entry': 'For each change',
  standing: 'Standing',
  automatic: 'Automatic',
});

/**
 * What the dashboard calls a setting.
 *
 * @param {string} path - Dotted path, e.g. `swarm.maxAttempts`
 * @returns {string} e.g. `Attempts per job`
 */
export const settingName = path => {
  const [section, ...keys] = path.split('.');
  const key = keys.at(-1) ?? section;
  let shared;
  if (section === 'providers' && keys.length === 2) {
    shared = PROVIDER_NAMES[key];
  } else if (section === 'gitPolicy' || section === 'mergeQueue') {
    shared = keys.length ? POLICY_NAMES[key] : undefined;
  }

  return NAMES[path] ?? shared ?? humanize(key);
};

/**
 * What one of a setting's fixed choices does.
 *
 * @param {string} path - Dotted path, e.g. `swarm.defaultMode`
 * @param {string} value - The stored choice, e.g. `rw`
 * @returns {string} e.g. `Read and write`
 */
export const choiceName = (path, value) =>
  CHOICES[path]?.[value] ??
  ANY_CHOICES[value] ??
  humanize(value.replaceAll('-', ' '));

/** How an orchestrator can run, as every form offers it. */
export const MODE_OPTIONS = ['tmux', 'headless'].map(value => ({
  value,
  label: choiceName('orchestrator.mode', value),
}));
