import { jobCapacity, jobCapacityText } from '#executor/capacity.mjs';
import { signingIdentityWarning } from '#executor/commit-signing.mjs';

/** @import { JobCapacity, StartProbe } from '#executor/types.d.ts' */
/** @import { Check, DaemonRuntime } from '../types.d.ts' */

/**
 * What the daemon found when it tried what a job needs.
 *
 * @param {StartProbe | undefined} probe - Its findings, none from an older
 * daemon or for a caller who may not ask
 * @returns {Check[]} The check, none without findings
 */
const startChecks = probe => {
  // Without an agent user only the hook paths are tried: nothing to report.
  if (!probe || (!probe.isolated && probe.problems.length === 0)) {
    return [];
  }

  const { problems, commands } = probe;
  const found = commands.length ? `, and finds ${commands.join(', ')}` : '';
  const works = `the agent user reads a job's launch file, writes its folder and runs the review sandbox${found}`;

  return [
    {
      id: 'job-start',
      label: 'job start',
      status: problems.length ? 'fail' : 'ok',
      detail: problems.length ? problems.join('. ') : works,
    },
  ];
};

/**
 * Whether this node's executor leases jobs.
 *
 * @param {any} executor - `GET /executor`, or null
 * @returns {Check[]} The executor check, none when it does not run here
 */
const executorChecks = executor => {
  if (!executor?.running) {
    return [];
  }

  const { ready, launcher, probe, diskProblem } = executor;
  const notReady = diskProblem || executor.notReady;
  const leases = ready && !diskProblem;
  // Not a failure: some of these still let jobs start.
  const doubt = probe?.problems.length ? ', but see job start' : '';
  let status = 'fail';
  if (leases) {
    status = doubt ? 'warn' : 'ok';
  }

  return [
    ...startChecks(probe),
    {
      id: 'executor',
      label: 'executor',
      status: /** @type {Check['status']} */ (status),
      detail: leases
        ? `ready${launcher ? `, jobs start ${launcher}` : ''}${doubt}`
        : `not ready, no jobs are leased: ${notReady ?? 'still starting'}`,
    },
  ];
};

/**
 * What an orchestrator waiting on its CLI's sign-in or first-run screen needs
 * from a person: no prompt gets it past them.
 *
 * @param {string | undefined} state - Its state
 * @param {string} attach - The command that attaches to its pane
 * @returns {string | null} The hint, null on any other state
 */
const screenHint = (state, attach) => {
  if (state === 'needs_login') {
    return `waiting on its CLI to sign in (vespiary accounts login <id>, or ${attach})`;
  }

  if (state === 'needs_setup') {
    return `waiting on its CLI's first-run setup (${attach})`;
  }

  return null;
};

/**
 * Whether one orchestrator runs, unless it is disabled.
 *
 * @param {any} orchestrator - Its entry in `GET /status`
 * @param {boolean} enabled - Whether its settings switch it on
 * @param {string} id - The orchestrator
 * @returns {Check} The orchestrator check
 */
const orchestratorCheck = (orchestrator, enabled, id) => {
  const main = id === 'main';
  const check = {
    id: main ? 'orchestrator' : `orchestrator:${id}`,
    label: main ? 'orchestrator' : `orchestrator ${id}`,
  };

  if (!enabled) {
    return { ...check, status: 'skip', detail: 'disabled in settings' };
  }

  if (orchestrator.state === 'failed') {
    const error = orchestrator.error ? `: ${orchestrator.error}` : '';
    const restart = main
      ? 'vespiary orchestrator restart'
      : `vespiary orchestrators restart ${id}`;

    return {
      ...check,
      status: 'fail',
      detail: `failed${error} (${restart})`,
    };
  }

  const waiting = screenHint(
    orchestrator.state,
    main
      ? 'vespiary orchestrator attach'
      : `vespiary orchestrators attach ${id}`
  );
  if (waiting) {
    return { ...check, status: 'warn', detail: waiting };
  }

  const reason = orchestrator.reason ? ` (${orchestrator.reason})` : '';

  return {
    ...check,
    status: orchestrator.state === 'stopped' ? 'warn' : 'ok',
    detail: `${orchestrator.state ?? 'unknown'}${reason}`,
  };
};

/**
 * One check per orchestrator: `main` from the status' own orchestrator part,
 * as older daemons report only that, then every other enabled one. A
 * satellite never leads, so it runs none.
 *
 * @param {any} status - `GET /status`
 * @param {any} settings - Every settings section
 * @returns {Check[]} The orchestrator checks
 */
const orchestratorChecks = (status, settings) => {
  if (status.node?.mode === 'satellite') {
    return [
      {
        id: 'orchestrator',
        label: 'orchestrator',
        status: 'skip',
        detail: 'a satellite never runs the orchestrator',
      },
    ];
  }

  const others = (status.orchestrators ?? []).filter(
    (/** @type {any} */ entry) => entry.id !== 'main' && entry.enabled
  );

  return [
    orchestratorCheck(
      status.orchestrator ?? {},
      settings.orchestrator?.enabled !== false,
      'main'
    ),
    ...others.map((/** @type {any} */ entry) =>
      orchestratorCheck(entry, true, entry.id)
    ),
  ];
};

const RESUME = 'vespiary swarm max-jobs <n> resumes it';

/**
 * What a job limit says, in the words `vespiary nodes ls` and the dashboard
 * show it (`jobCapacityText`), with what to do about a paused swarm and that
 * `swarm.maxConcurrentJobs` does not apply where the node's own
 * `cluster.capacity` wins over it.
 *
 * @param {JobCapacity} capacity - The executor's `jobCapacity`
 * @returns {{ status: Check['status'], detail: string }} The verdict
 */
const capacityVerdict = capacity => {
  const text = jobCapacityText(capacity);

  if (capacity.source === 'settings' && capacity.settings === 0) {
    return { status: 'warn', detail: `${text}; ${RESUME}` };
  }

  const unused =
    capacity.source === 'node' && capacity.settings !== null
      ? `; swarm.maxConcurrentJobs ${capacity.settings} does not apply here`
      : '';

  return { status: 'ok', detail: `${text}${unused}` };
};

/**
 * How many jobs this node runs at once and why: the limit its executor
 * applies, else, from a daemon too old to say or without an executor here,
 * `swarm.maxConcurrentJobs`.
 *
 * @param {any} settings - Every settings section
 * @param {any} executor - `GET /executor`, or null
 * @returns {Check} The capacity check
 */
const capacityCheck = (settings, executor) => {
  const check = { id: 'swarm', label: 'capacity' };

  if (executor?.running && executor.jobCapacity) {
    return { ...check, ...capacityVerdict(executor.jobCapacity) };
  }

  const verdict = capacityVerdict(
    jobCapacity({
      agents: true,
      node: null,
      settings: settings.swarm?.maxConcurrentJobs ?? null,
    })
  );

  return {
    ...check,
    status: verdict.status,
    detail:
      verdict.status === 'ok'
        ? `${verdict.detail}, unless this node's cluster.capacity says otherwise`
        : verdict.detail,
  };
};

/**
 * A check over configured items where some may be in error: warn with the
 * broken ones, ok with the count, or skip when there are none.
 *
 * @param
 * {{ id: string, label: string, items: any[], broken: string[], none: string }}
 * options - The check id and label, the items, what is wrong with them and the
 * text without any
 * @returns {Check} The check
 */
const configuredCheck = ({ id, label, items, broken, none }) => {
  if (broken.length) {
    return { id, label, status: 'warn', detail: broken.join('; ') };
  }

  if (items.length) {
    return { id, label, status: 'ok', detail: `${items.length} configured` };
  }

  return { id, label, status: 'skip', detail: none };
};

/**
 * Chat channels that are enabled but in error.
 *
 * @param {any[] | null} channels - `GET /messaging/channels`, or null
 * @returns {Check[]} The channels check, none without the messaging module
 */
const channelChecks = channels => {
  if (!channels) {
    return [];
  }

  const broken = channels
    .filter(channel => channel.enabled && channel.status === 'error')
    .map(
      channel =>
        `${channel.id} in error${channel.detail ? `: ${channel.detail}` : ''}`
    );

  return [
    configuredCheck({
      id: 'messaging',
      label: 'chat channels',
      items: channels,
      broken,
      none: 'none configured',
    }),
  ];
};

/**
 * Enabled provider accounts whose last use failed.
 *
 * @param {any[]} accounts - `GET /accounts`
 * @returns {Check} The accounts check
 */
const accountsCheck = accounts =>
  configuredCheck({
    id: 'accounts',
    label: 'accounts',
    items: accounts,
    broken: accounts
      .filter(account => account.enabled && account.lastError)
      .map(
        account => `${account.provider}/${account.label}: ${account.lastError}`
      ),
    none: 'none: agents use their own CLI login',
  });

/**
 * Whether commits this node signs carry an email a forge can verify.
 *
 * @param {any} settings - Every settings section
 * @returns {Check[]} The signing check, none when signing is off
 */
const signingChecks = settings => {
  const executor = settings.executor;
  if (!executor?.signing?.enabled) {
    return [];
  }

  const warning = signingIdentityWarning(executor);
  const check = { id: 'signing', label: 'commit signing' };

  return [
    warning
      ? {
          ...check,
          status: 'warn',
          detail: `${warning} (vespiary config set executor.gitUser.email <email>)`,
        }
      : { ...check, status: 'ok', detail: `as ${executor.gitUser.email}` },
  ];
};

/**
 * State the daemon reports that keeps work from happening: a failed
 * orchestrator, a paused swarm, chat channels and accounts in error, and
 * signed commits no forge can verify; and how many jobs this node runs.
 *
 * @param {any} status - `GET /status`
 * @param {any} settings - Every settings section
 * @param {DaemonRuntime} runtime - Channels, accounts and the executor
 * @returns {Check[]} The checks
 */
export const runtimeChecks = (status, settings, runtime) => [
  ...executorChecks(runtime.executor),
  ...orchestratorChecks(status, settings),
  ...(status.approvals?.unfiledDecisions ?? []).map(
    (/** @type {string} */ id) => ({
      id: `decision:${id}`,
      label: `orchestrator ${id} decisions`,
      status: 'warn',
      detail: 'waiting for a human, and the question could not be posted',
    })
  ),
  capacityCheck(settings, runtime.executor),
  ...channelChecks(runtime.channels),
  accountsCheck(runtime.accounts),
  ...signingChecks(settings),
];
