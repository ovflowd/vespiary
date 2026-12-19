import { mkdir, rm } from 'node:fs/promises';

import { unavailable } from '#core/errors.mjs';
import { writeFileAtomic } from '#core/fs.mjs';
import { prepareTransport } from '#git/transport.mjs';
import { checkLocalTools } from '#providers/local/tools.mjs';
import { getProvider } from '#providers/registry.mjs';
import { roleProblem } from '#providers/roles.mjs';
import { commandsOf } from '#security/deployed-hooks.mjs';
import { isFileProject } from '#services/projects.mjs';

import { selectAccount } from './account-lending.mjs';
import { agentAccess, gateCommand } from './agent-access.mjs';
import { deliver } from './catalog.mjs';
import { PermanentJobError } from './errors.mjs';
import { chmodNoFollow } from './files.mjs';
import { agentGit, grantSigningConfig } from './git-access.mjs';
import { gpuEnv, gpuGrant, wantsGpu } from './gpu.mjs';
import { resetAttempt } from './job-files.mjs';
import {
  agentEnv,
  setupSpec,
  writeAgentFiles,
  writeLaunchSpec,
} from './launch-files.mjs';
import { promptText } from './prompt.mjs';
import { confineReadOnly } from './provider-sandbox.mjs';
import { repositoryIdentity } from './publish.mjs';
import { parentReview, reviewCwd } from './review-export.mjs';
import { attemptScratch } from './review-scratch.mjs';
import { bestEffort } from './runtime.mjs';
import { prepareSource } from './sources.mjs';
import { saveState } from './state.mjs';

/** @import { Settings } from '#config/types.d.ts' */
/** @import { GitGrant } from '#git/types.d.ts' */
/** @import { DetectResult } from '#providers/types.d.ts' */
/** @import { LeasedJob, Project } from '#services/types.d.ts' */
/**
 * @import {
 *   ExecutorRuntime,
 *   GitConfigPair,
 *   GpuGrant,
 *   PreparedJob,
 *   ResolvedJob,
 *   TrackedJob,
 *   Workspace,
 * } from './types.d.ts'
 */

/**
 * The job directory for a new attempt. Isolated, the agent writes its status
 * and output there; sticky, it cannot replace the daemon's files.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 * @returns {Promise<void>}
 */
const prepareJobDir = async (runtime, item) => {
  const { dir } = runtime.paths.job(item.id);
  await mkdir(dir, { recursive: true, mode: 0o700 });

  if (runtime.isolated) {
    await chmodNoFollow(dir, 0o1770);
  }

  await resetAttempt(runtime.paths, item.state.job);
};

/** @param {Settings} all - Current settings
 * @param {string} provider - Job provider */
const providerSettings = (all, provider) =>
  all.providers[/** @type {keyof Settings['providers']} */ (provider)];

/**
 * Picks the job's model and checks its provider, as detected on this node,
 * can run it in this role.
 *
 * @param {TrackedJob} item - The job
 * @param {Settings} all - Every settings section
 * @param {DetectResult} detected - What detection found of the provider
 * @returns {string | null} The model, or null for the provider's default
 * @throws {VespiaryError} E_UNAVAILABLE, retryable, when this node's
 * platform cannot run the provider: another node may
 * @throws {PermanentJobError} When the provider cannot run the job
 */
export const chooseModel = (item, all, detected) => {
  const { job } = item.state;
  const settings = /** @type {{ model?: string | null }} */ (
    providerSettings(all, job.provider)
  );
  const model = job.model ?? settings.model ?? null;
  const problem = roleProblem(
    job.provider,
    {
      role: job.kind === 'review' ? 'review' : 'swarm',
      model,
      jobMode: job.mode,
      providers: all.providers,
    },
    detected
  );
  if (
    problem &&
    detected.local &&
    (!detected.local.supported || !detected.local.running)
  ) {
    throw unavailable(problem);
  }

  if (problem) {
    throw new PermanentJobError(problem);
  }

  return model;
};

/**
 * The GPU a job asked for, as found on this node.
 *
 * @param {TrackedJob} item - The job
 * @returns {Promise<GpuGrant | null | undefined>} The GPU and its docker
 * flags, null when the node shows none, undefined when the job asked for none
 */
const requestedGpu = async item => {
  if (!wantsGpu(item.state.job)) {
    return undefined;
  }

  const grant = await gpuGrant();

  return grant;
};

/**
 * The scratch directory, cleared, and the prompt file, which tells a GPU job
 * about the GPU found here. An isolated agent can leave entries in scratch
 * the daemon may not remove; the wrapper clears them when it ends.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 * @param {{ project: Project, workspace: Workspace, commits: boolean }}
 * target - Where the job runs and whether its agent can commit
 * @returns {Promise<{gpu:GpuGrant|null|undefined, scratch:string, reviewExport:boolean}>} Launch directories and GPU grant
 */
const prepareScratch = async (
  runtime,
  item,
  { project, workspace, commits }
) => {
  const gpu = await requestedGpu(item);
  const files = runtime.paths.job(item.id);
  await bestEffort(
    runtime,
    { what: 'clear the scratch directory', jobId: item.id },
    () => rm(files.scratch, { recursive: true, force: true })
  );
  const reviewExport = parentReview(item.state.job) && workspace.isGit;
  const scratch = reviewExport
    ? attemptScratch(files.scratch, item.state.attempt)
    : files.scratch;
  if (!reviewExport) {
    await mkdir(files.scratch, { recursive: true, mode: 0o700 });

    if (runtime.isolated) {
      await chmodNoFollow(files.scratch, 0o770);
    }
  }

  let context = item.state.job.agent?.context ?? '';
  if (!item.state.job.agent) {
    context = await runtime.ctx.services.memories.context(item.state.job);
  }
  const prompt = promptText(runtime.paths, {
    scratch,
    job: { ...item.state.job, prompt: context + item.state.job.prompt },
    project,
    workspace,
    push: item.state.push,
    commits,
    gpu,
  });
  await writeFileAtomic(
    files.prompt,
    prompt,
    runtime.isolated ? { mode: 0o640 } : {}
  );

  return { gpu, scratch, reviewExport };
};

/**
 * The job's git grant, and its workspace cloned or fetched with the grant's
 * credential (the key file, if any, is gone once this returns). A file
 * project's snapshot is pulled first, under the same project lock.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 * @param {Project} project - Its project
 * @returns {Promise<{ grant: GitGrant, workspace: Workspace }>} The grant and
 * the workspace
 */
const gitWorkspace = async (runtime, item, project) => {
  const grant = await runtime.git.grant(item, 'job');
  for (const note of grant.notes) {
    runtime.log.warn({ jobId: item.id }, note);
  }

  const transport = await prepareTransport(runtime.paths.home, grant.transport);
  try {
    const workspace = await runtime.workspaces.prepare(
      item.state.job,
      project,
      transport.env,
      () => prepareSource(runtime, project, item.state.job.id)
    );

    return { grant, workspace };
  } finally {
    await transport.dispose();
  }
};

/**
 * Resolves the job's settings, account and workspace into its state.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 * @param {Settings} all - Every settings section
 * @returns {Promise<ResolvedJob>} The project, what was detected of the
 * provider, the account and the workspace
 */
const resolveJob = async (runtime, item, all) => {
  const { services, config } = runtime.ctx;
  const { job } = item.state;
  item.state.timeoutMin = all.swarm.jobTimeoutMin;
  await saveState(runtime.paths, item);
  const detected = await runtime.detector.detect(job.provider, all.providers, {
    force: job.provider === 'claude' && all.security.gate.enabled,
  });
  await checkLocalTools(detected, job.model);
  item.state.model = chooseModel(item, all, detected);
  let project = job.project;
  if (!project) {
    project = await services.projects.get(job.projectId);
  }

  const account = await selectAccount(runtime, item);
  item.state.accountId = account?.id ?? null;
  job.project = project;
  const { grant, workspace } = await gitWorkspace(runtime, item, project);
  if (job.restart) {
    workspace.repositoryIdentity = job.restart.repositoryIdentity;
  } else if (job.mode === 'rw' && workspace.isGit && !isFileProject(project)) {
    workspace.repositoryIdentity = await repositoryIdentity(project, {
      cwd: workspace.root,
      env: runtime.gitEnvironment,
    });
  }
  item.state.workspace = workspace;
  item.state.push =
    job.mode === 'rw' &&
    (project.pushBranches ||
      (config.cluster.mode !== 'standalone' && project.sourceKind === 'git'));

  item.state.localBranches = !item.state.push && !isFileProject(project);
  return { account, workspace, project, detected, grant };
};

/**
 * What the agent's sandbox may write outside the worktree: its scratch, and
 * the shared repository for a job that commits.
 *
 * @param {LeasedJob} job - The job
 * @param {string} scratch - Its scratch directory
 * @param {Workspace} workspace - Its workspace
 * @returns {string[]} The directories
 */
const writableRootsOf = (job, scratch, workspace) => {
  const roots = [scratch];
  if (workspace.commonDir && job.mode === 'rw') {
    roots.push(workspace.commonDir);
  }

  return roots;
};

/**
 * The signing config of a read-write job's agent: commits the agent makes
 * itself are signed the same way as the one the executor makes at the end.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 * @param {GitGrant} grant - The job's grant
 * @param {Settings} all - Every settings section
 * @returns {Promise<GitConfigPair[] | null>} The config, or null
 */
const agentSigning = async (runtime, item, grant, all) => {
  if (item.state.job.mode !== 'rw') {
    return null;
  }

  const config = await grantSigningConfig(runtime, grant, all.executor.signing);

  return config;
};

/**
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 * @param {Settings} all - Current settings
 */
async function prepareProvider(runtime, item, all) {
  const resolved = await resolveJob(runtime, item, all);
  const { workspace, project } = resolved;
  const adapter = getProvider(item.state.job.provider);
  const settings = providerSettings(all, item.state.job.provider);
  const dirs = await prepareScratch(runtime, item, {
    project,
    workspace,
    commits: adapter.canCommit?.(settings) ?? true,
  });
  const restrict =
    item.state.job.mode === 'ro' &&
    !dirs.reviewExport &&
    !adapter.capabilitiesFor(settings, resolved.detected).sandbox;
  return { ...resolved, ...dirs, adapter, settings, restrict };
}

/**
 * Everything an attempt needs before its wrapper starts: job directory,
 * account, workspace, prompt, agent access, provider files, setup and
 * `launch.json`. Runs as `preparing`: any failure fails the lease.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 * @returns {Promise<PreparedJob>} The wrapper's environment, the account and
 * the workspace
 */
export const prepare = async (runtime, item) => {
  const { job } = item.state;
  await prepareJobDir(runtime, item);
  const all = await runtime.ctx.services.settings.getAll();
  const files = runtime.paths.job(job.id);
  const target = await prepareProvider(runtime, item, all);
  const { account, workspace, project, detected, grant } = target;
  const { adapter, settings, gpu, scratch, reviewExport } = target;
  const endpoint = await agentAccess(runtime, item, all.swarm.jobTimeoutMin);
  const gate = await gateCommand(runtime, endpoint, job.provider);

  const signing = await agentSigning(runtime, item, grant, all);
  const invocation = adapter.buildExec({
    promptFile: files.prompt,
    resultFile: reviewExport ? undefined : files.result,
    filesDir: files.dir,
    instructionCwd: workspace.cwd,
    reviewExport,
    cwd: reviewExport ? reviewCwd(workspace, scratch) : workspace.cwd,
    settings,
    allProviders: all.providers,
    model: item.state.model,
    effort: job.effort,
    mode: job.mode,
    mcp: endpoint && { url: endpoint.mcpUrl, token: endpoint.token },
    gateCommand: gate,
    approvalTimeoutSec: all.messaging.approvals.timeoutSec,
    writableRoots: writableRootsOf(job, scratch, workspace),
    account,
    detected,
  });
  item.state.hookCommands = commandsOf({ gateCommand: gate });
  await deliver(runtime, item, invocation, detected?.version);
  await writeAgentFiles(runtime, item, invocation);
  await confineReadOnly(invocation, runtime.baseEnv, {
    needed: target.restrict,
    scratch,
    home: account?.home,
  });
  const setup = await setupSpec(runtime, { job, project, workspace });
  item.state.guard = await runtime.workspaces.snapshot(workspace.commonDir);
  await writeLaunchSpec(runtime, item, {
    invocation,
    workspace,
    setup,
    jobTimeoutMin: all.swarm.jobTimeoutMin,
  });
  const env = await agentEnv(runtime, {
    workspace,
    jobId: job.id,
    project,
    endpoint,
    signing,
    ...agentGit(grant),
    reviewExport,
    scratch,
    invocation,
  });
  return { env: { ...env, ...gpuEnv(gpu) }, account, workspace };
};
