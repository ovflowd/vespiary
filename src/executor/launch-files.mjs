import { basename, dirname, join } from 'node:path';

import { writeJsonAtomic } from '#core/atomic-write.mjs';
import { MINUTE_MS } from '#core/constants.mjs';
import { invalid } from '#core/errors.mjs';
import { pathExists } from '#core/file-entry.mjs';
import { readTextFile } from '#core/fs.mjs';
import { missingLockEntry } from '#core/lockfile.mjs';
import { minimalEnv } from '#core/process.mjs';
import { shellJoin } from '#core/shell.mjs';
import { effectivePolicy } from '#git/policy.mjs';
import { policyFor as queuePolicy } from '#git/queue/policy.mjs';
import { writeInvocationFiles } from '#providers/invocation-files.mjs';

import {
  LAUNCH_FILE,
  SETUP_ENV,
  SETUP_MARKER,
  SETUP_TIMEOUT_MS,
  WRAPPER_TIMEOUT_SLACK_MS,
} from './constants.mjs';
import { chmodNoFollow } from './files.mjs';
import { gitConfigEnv, workspaceConfig } from './git.mjs';
import { jobEnvironment } from './job-environment.mjs';
import { withUserRuntimeDir } from './launcher.mjs';
import { parentReview, reviewCwd } from './review-export.mjs';
import { checkInstallTree, REVIEW_ARGS } from './review-install.mjs';
import { attemptScratch } from './review-scratch.mjs';
import { saveState } from './state.mjs';

/** @import { Invocation } from '#providers/types.d.ts' */
/** @import { Job, Project } from '#services/types.d.ts' */
/**
 * @import {
 *   AgentEnvInput,
 *   ExecutorRuntime,
 *   GitConfigPair,
 *   LaunchSpec,
 *   LaunchSpecInput,
 *   TrackedJob,
 *   Workspace,
 * } from './types.d.ts'
 */

/**
 * Writes the config files the provider's invocation needs. Those in the job
 * directory hold credentials (MCP config) and are removed when the job ends;
 * isolated, the agent's group may read and write them.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 * @param {Invocation} invocation - The provider's invocation
 * @returns {Promise<void>}
 */
export const writeAgentFiles = async (runtime, item, invocation) => {
  const files = runtime.paths.job(item.id);
  const written = await writeInvocationFiles(invocation.files);
  item.state.secretFiles.push(
    ...written.filter(path => path.startsWith(files.dir))
  );
  await saveState(runtime.paths, item);

  if (runtime.isolated) {
    for (const file of invocation.files) {
      await chmodNoFollow(file.path, 0o660);
    }
  }
};

/** `npm ci` refuses the lockfile a regeneration still has to update. The rule
 * runs again with the others, which report how each command ended.
 * @param {string} command - Project setup
 * @param {Job['metadata']} [metadata] - Merge queue inputs
 * @returns {string} Setup that starts with a conflicted lockfile */
const lockfileFirst = (command, { generateFrom, regenerate, prior } = {}) => {
  const rule =
    generateFrom &&
    regenerate?.find((/** @type {{paths:string[]}} */ { paths }) =>
      paths.some(
        path => lockfileManager(path) === 'npm' && prior?.files.includes(path)
      )
    );
  return rule ? `${shellJoin(rule.command)} || exit; ${command}` : command;
};

/**
 * The setup the wrapper runs first, as the agent's user (it runs the
 * repository's code): only in a new worktree, or when the setup command changed
 * since it last succeeded there.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {{ job: Job, project: Project, workspace: Workspace }} input
 * - The job, its project and workspace
 * @returns {Promise<LaunchSpec['setup']>} The setup, or null when there is
 * nothing to run
 */
export const setupSpec = async (runtime, { job, project, workspace }) => {
  const jobId = job.id;
  let command = project.setupCommand;
  if (
    !command &&
    project.reviewInstall === true &&
    (project.sourceKind === 'git' || project.sourceKind === 'path') &&
    workspace.isGit &&
    job.kind === 'review' &&
    job.mode === 'ro'
  ) {
    const locked = await pathExists(join(workspace.cwd, 'package-lock.json'));
    if (locked) {
      command = ['npm', ...REVIEW_ARGS].join(' ');
    }
  }
  if (!command) {
    return null;
  }
  command = lockfileFirst(command, job.metadata);
  command = await prepareLock(runtime, { job, project, workspace }, command);

  const marker = await readTextFile(
    join(runtime.paths.job(jobId).dir, SETUP_MARKER)
  );
  if (!parentReview(job) && !workspace.created && marker === command) {
    return null;
  }

  if (!project.setupCommand) {
    await checkInstallTree(workspace.root, workspace.cwd);
  }

  return {
    command,
    reviewInstall: !project.setupCommand,
    env: [...Object.keys(minimalEnv(runtime.baseEnv)), ...SETUP_ENV],
    timeoutMs: SETUP_TIMEOUT_MS,
  };
};

/**
 * @param {GitConfigPair} pair - Protected repository setting
 * @returns {boolean}
 * True for the case-insensitive Git hook-path configuration key.
 */
const isHooksPath = ([key]) => key.toLowerCase() === 'core.hookspath';

/**
 * @param {TrackedJob} item - The review
 * @param {Workspace} workspace - Its detached checkout
 * @returns {NonNullable<LaunchSpec['review']>} What the wrapper exports for it
 */
const reviewSpec = (item, { root, baseCommit, instructions = [] }) => ({
  root,
  commit: baseCommit ?? '',
  account: Boolean(item.state.lentLogin),
  instructions,
});

/**
 * Writes `launch.json`, what the wrapper runs.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 * @param {LaunchSpecInput} input - The provider's invocation, where it runs,
 * the setup and the job timeout
 * @returns {Promise<LaunchSpec>} Trusted wrapper configuration
 */
export const writeLaunchSpec = async (runtime, item, input) => {
  const { job, attempt, model } = item.state;
  const { invocation, workspace } = input;
  const review = parentReview(job) && workspace.isGit;
  const files = runtime.paths.job(job.id);
  /** @type {LaunchSpec} */
  const spec = {
    version: 1,
    ...(job.createdBy === 'merge-queue' &&
    job.mode === 'rw' &&
    job.metadata.deterministic === true &&
    !job.metadata.generateFrom
      ? { checks: [], queueIntegration: true }
      : {}),
    gate: input.gate,
    pendingMerge: workspace.pendingMerge,
    workspaceRoot: workspace.isGit && !review ? workspace.root : undefined,
    ...(job.createdBy === 'merge-queue' &&
    (job.mode === 'ro' || job.metadata.generateFrom)
      ? {
          checks: job.metadata.checks,
          checksEnv: [
            ...Object.keys(minimalEnv(runtime.baseEnv)),
            ...SETUP_ENV,
          ],
        }
      : {}),
    jobId: job.id,
    attempt,
    provider: job.provider,
    parser: invocation.parser,
    model,
    command: invocation.command,
    args: invocation.args,
    cwd: review
      ? reviewCwd(workspace, attemptScratch(files.scratch, attempt))
      : workspace.cwd,
    review: review ? reviewSpec(item, workspace) : undefined,
    stdin: invocation.stdin,
    // The executor enforces the timeout while it runs; the wrapper's own limit
    // only matters while it is down.
    timeoutMs: input.jobTimeoutMin * MINUTE_MS + WRAPPER_TIMEOUT_SLACK_MS,
    cancelGraceMs: runtime.timings.cancelGraceMs,
    shared: runtime.isolated,
    setup: input.setup,
  };
  await configureHooks(runtime, item, input, spec);

  await writeJsonAtomic(
    join(runtime.paths.job(job.id).dir, LAUNCH_FILE),
    spec,
    runtime.isolated ? { mode: 0o640 } : {}
  );
  return spec;
};

/**
 * Reject malformed provider entries before appending protected Git settings.
 * GIT_CONFIG_PARAMETERS would be processed after the indexed settings.
 *
 * @param {Record<string, string>} env - Provider environment
 * @returns {number} Number of complete inherited pairs
 */
const providerConfigCount = env => {
  const { GIT_CONFIG_COUNT: raw = '0' } = env;
  const count = Number(raw);
  const indexed = Object.keys(env).filter(key =>
    /^GIT_CONFIG_(KEY|VALUE)_/.test(key)
  );
  if (
    env.GIT_CONFIG_PARAMETERS !== undefined ||
    typeof raw !== 'string' ||
    !/^(0|[1-9]\d*)$/.test(raw) ||
    !Number.isSafeInteger(count) ||
    indexed.length !== count * 2
  ) {
    throw new Error('Invalid provider Git configuration');
  }
  for (let i = 0; i < count; i++) {
    const key = env[`GIT_CONFIG_KEY_${i}`];
    const value = env[`GIT_CONFIG_VALUE_${i}`];
    if (
      typeof key !== 'string' ||
      key.includes('\0') ||
      !/^[a-zA-Z0-9-]+\.(?:.*\.)?[a-zA-Z][a-zA-Z0-9-]*$/.test(key) ||
      typeof value !== 'string' ||
      value.includes('\0')
    ) {
      throw new Error(`Invalid provider Git configuration at index ${i}`);
    }
  }
  return count;
};

/**
 * The environment the wrapper and the agent run with: the minimal one
 * (with the scratch directory as home), scratch as the temp
 * directory, the job's identity and API access, the signing config, and the
 * provider's own.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {AgentEnvInput} input - The job, its project, API access, signing
 * config and invocation
 * @returns {Promise<Record<string, string>>} The environment
 */
export const agentEnv = async (runtime, input) => {
  const scratch = input.scratch ?? runtime.paths.job(input.jobId).scratch;
  const minimal = minimalEnv(runtime.baseEnv);
  /** @type {Record<string, string>} */
  let base;
  if (runtime.isolated) {
    const { XDG_RUNTIME_DIR: _runtimeDir, ...rest } = minimal;
    base = rest;
  } else {
    base = await withUserRuntimeDir(minimal);
  }

  /** @type {GitConfigPair[]} */
  const gitConfig = [...input.identity, ...(input.signing ?? [])];
  if (input.workspace.isGit) {
    gitConfig.push(...workspaceConfig(input.workspace.root));
  }
  if (input.reviewExport) {
    // Outside the settings Git reads from files, which a review has none of.
    gitConfig.push(['core.attributesFile', '/dev/null']);
  }
  /** @type {Record<string, string>} */
  const access = input.endpoint
    ? { VESPIARY_URL: input.endpoint.url, VESPIARY_TOKEN: input.endpoint.token }
    : {};

  const jobEnv = {
    ...base,
    TMPDIR: scratch,
    VESPIARY_COMMIT_MESSAGE: join(scratch, 'commit-message'),
    TMP: scratch,
    TEMP: scratch,
    GIT_TERMINAL_PROMPT: '0',
    VESPIARY_JOB_ID: input.jobId,
    VESPIARY_PROJECT: input.project.name,
    ...access,
  };
  const env = {
    ...jobEnv,
    ...input.invocation.env,
    HOME: scratch,
    ...gitConfigEnv(gitConfig, providerConfigCount(input.invocation.env)),
    ...(input.reviewExport && {
      TMPDIR: scratch,
      TMP: scratch,
      TEMP: scratch,
      GIT_OPTIONAL_LOCKS: '0',
      npm_config_cache: join(scratch, '.npm'),
    }),
  };
  return jobEnvironment(env);
};

/** Configure pre-push commands only for writable Git jobs.
 * @param {ExecutorRuntime} runtime - Executor runtime
 * @param {TrackedJob} item - The job
 * @param {LaunchSpecInput} input - Launch options
 * @param {LaunchSpec} spec - Wrapper configuration
 */
const configureHooks = async (runtime, item, input, spec) => {
  const { job, guard } = item.state;
  if (item.state.push && job.mode === 'rw' && input.workspace.isGit) {
    const defaults = await runtime.ctx.services.settings.get('gitPolicy');
    const policy = effectivePolicy(
      defaults,
      job.project?.providerOverrides ?? {}
    );
    const hooks = [...policy.prePush];
    if (policy.repoPrePush) {
      hooks.push({
        command: [
          'git',
          'hook',
          'run',
          '--ignore-missing',
          'pre-push',
          '--',
          'origin',
          job.project?.source ?? 'origin',
        ],
        cwd: '.',
        timeoutSeconds: 300,
        failure: 'block',
      });
    }
    if (hooks.length) {
      if (!runtime.isolated) {
        throw invalid('Git hooks require an isolated agent user');
      }
      const { root, commonDir } = input.workspace;
      const hooksPath = guard?.config.findLast(isHooksPath)?.[1];
      spec.hookWorkspace = { root, commonDir, hooksPath };
      spec.prePush = hooks;
    }
  }
};

/** A frozen install would fail before the writer could repair the lock.
 * Run only a current project rule and still require normal setup.
 * @param {ExecutorRuntime} runtime - Worker
 * @param {{job:Job,project:Project,workspace:Workspace}} input - Writable fix
 * @param {string} command - Normal setup
 * @returns {Promise<string>} Setup with any lockfile regeneration first */
async function prepareLock(runtime, { job, project, workspace }, command) {
  const repair =
    (job.createdBy === 'review-autopilot' ||
      typeof job.metadata?.recoveryCopy === 'string') &&
    job.metadata?.repairLockfile === true;
  if (
    job.mode !== 'rw' ||
    job.kind !== 'agent' ||
    job.createdBy === 'merge-queue' ||
    !(repair || missingLockEntry(job.error))
  ) {
    return command;
  }
  const policy = await queuePolicy(runtime.ctx, project);
  const words = command.split(/[\s'";&|]+/);
  const candidates = (policy.enabled ? policy.regenerate : []).flatMap(rule =>
    rule.paths.flatMap(path => {
      const manager = lockfileManager(path);
      if (!manager) {
        return [];
      }
      const directory = dirname(path);
      const named =
        words.includes(path) ||
        (directory !== '.' &&
          (words.includes(directory) || words.includes(`./${directory}`)));
      return [
        {
          rule,
          path,
          rank: Number(named) * 2 + Number(words.includes(manager)),
        },
      ];
    })
  );
  for (const { rule, path } of candidates.toSorted((a, b) => b.rank - a.rank)) {
    const exists = await pathExists(join(workspace.cwd, path));
    if (exists) {
      return `${shellJoin(rule.command)} || exit; ${command}`;
    }
  }
  return command;
}

/** @param {string} path - Configured generation output
 * @returns {string|undefined} Package manager that owns this lockfile */
function lockfileManager(path) {
  switch (basename(path)) {
    case 'package-lock.json':
      return 'npm';
    case 'pnpm-lock.yaml':
      return 'pnpm';
    case 'yarn.lock':
      return 'yarn';
    case 'bun.lock':
    case 'bun.lockb':
      return 'bun';
  }
}
