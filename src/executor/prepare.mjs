import { mkdir, rm } from 'node:fs/promises';

import { unavailable } from '#core/errors.mjs';
import { writeFileAtomic } from '#core/fs.mjs';
import { getProvider } from '#providers/registry.mjs';
import { roleProblem } from '#providers/roles.mjs';

import { selectAccount } from './account-lending.mjs';
import { agentAccess, gateCommand } from './agent-access.mjs';
import { signingConfig } from './commit-signing.mjs';
import { PermanentJobError } from './errors.mjs';
import { chmodNoFollow } from './files.mjs';
import { resetAttempt } from './job-files.mjs';
import {
  agentEnv,
  setupSpec,
  writeAgentFiles,
  writeLaunchSpec,
} from './launch-files.mjs';
import { promptText } from './prompt.mjs';
import { bestEffort } from './runtime.mjs';
import { saveState } from './state.mjs';

/** @import { Settings } from '#config/types.d.ts' */
/** @import { DetectResult } from '#providers/types.d.ts' */
/** @import { Project } from '#services/types.d.ts' */
/**
 * @import {
 *   ExecutorRuntime,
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
    all.providers[/** @type {keyof Settings['providers']} */ (job.provider)]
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
  if (problem && detected.local && !detected.local.supported) {
    throw unavailable(problem);
  }

  if (problem) {
    throw new PermanentJobError(problem);
  }

  return model;
};

/**
 * The scratch directory, cleared, and the prompt file. An isolated agent can
 * leave entries in scratch the daemon may not remove; the wrapper clears them
 * when it ends.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 * @param {{ project: Project, workspace: Workspace, commits: boolean }}
 * target - Where the job runs and whether its agent can commit
 * @returns {Promise<void>}
 */
const prepareScratch = async (
  runtime,
  item,
  { project, workspace, commits }
) => {
  const files = runtime.paths.job(item.id);
  await bestEffort(
    runtime,
    { what: 'clear the scratch directory', jobId: item.id },
    () => rm(files.scratch, { recursive: true, force: true })
  );
  await mkdir(files.scratch, { recursive: true, mode: 0o700 });

  if (runtime.isolated) {
    await chmodNoFollow(files.scratch, 0o770);
  }

  const prompt = promptText(runtime.paths, {
    job: item.state.job,
    project,
    workspace,
    push: item.state.push,
    commits,
  });
  await writeFileAtomic(
    files.prompt,
    prompt,
    runtime.isolated ? { mode: 0o640 } : {}
  );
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
  const detected = await runtime.detector.detect(job.provider, all.providers);
  item.state.model = chooseModel(item, all, detected);
  let project = job.project;
  if (!project) {
    project = await services.projects.get(job.projectId);
  }

  const account = await selectAccount(runtime, item);
  item.state.accountId = account?.id ?? null;
  const workspace = await runtime.workspaces.prepare(job, project);
  item.state.workspace = workspace;
  item.state.push =
    job.mode === 'rw' &&
    (project.pushBranches ||
      (config.cluster.mode !== 'standalone' && project.sourceKind === 'git'));

  return { account, workspace, project, detected };
};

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
  const files = runtime.paths.job(job.id);
  await prepareJobDir(runtime, item);
  const all = await runtime.ctx.services.settings.getAll();
  const providers = all.providers;
  const { account, workspace, project, detected } = await resolveJob(
    runtime,
    item,
    all
  );
  const adapter = getProvider(job.provider);
  const settings =
    providers[/** @type {keyof Settings['providers']} */ (job.provider)];
  const commits = adapter.canCommit?.(settings) ?? true;
  await prepareScratch(runtime, item, { project, workspace, commits });
  const endpoint = await agentAccess(runtime, item, all.swarm.jobTimeoutMin);
  const gate = await gateCommand(runtime, endpoint);
  // Commits the agent makes itself are signed the same way as the one the
  // executor makes at the end.
  let signing = null;
  if (job.mode === 'rw') {
    signing = await signingConfig(runtime, all.executor.signing);
  }

  const writableRoots = [files.scratch];
  if (workspace.commonDir && job.mode === 'rw') {
    writableRoots.push(workspace.commonDir);
  }

  const invocation = adapter.buildExec({
    cwd: workspace.cwd,
    settings,
    allProviders: providers,
    model: item.state.model,
    mode: job.mode,
    promptFile: files.prompt,
    resultFile: files.result,
    mcp: endpoint && { url: endpoint.mcpUrl, token: endpoint.token },
    gateCommand: gate,
    approvalTimeoutSec: all.messaging.approvals.timeoutSec,
    filesDir: files.dir,
    writableRoots,
    account,
    detected,
  });
  await writeAgentFiles(runtime, item, invocation);
  const setup = await setupSpec(runtime, { jobId: job.id, project, workspace });
  item.state.guard = await runtime.workspaces.snapshot(workspace.commonDir);
  await writeLaunchSpec(runtime, item, {
    invocation,
    workspace,
    setup,
    jobTimeoutMin: all.swarm.jobTimeoutMin,
  });
  const env = await agentEnv(runtime, {
    jobId: job.id,
    project,
    endpoint,
    signing,
    invocation,
  });

  return { env, account, workspace };
};
