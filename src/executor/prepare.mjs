/** @import { AgentEndpoint } from './types.d.ts' */
/** @import { Invocation } from '#providers/types.d.ts' */

import { mkdir } from 'node:fs/promises';

import { writeFileAtomic } from '#core/atomic-write.mjs';
import { unavailable } from '#core/errors.mjs';
import { checkWorker, hunkJob } from '#git/queue/repair-policy.mjs';
import { prepareTransport } from '#git/transport.mjs';
import { getProvider } from '#providers/registry.mjs';
import { jobRoleQuery, roleProblem } from '#providers/roles.mjs';
import { commandsOf } from '#security/deployed-hooks.mjs';
import { pushesBranches } from '#services/project-model.mjs';
import { isFileProject } from '#services/projects.mjs';

import { selectAccount } from './account-lending.mjs';
import { agentAccess, gateCommand } from './agent-access.mjs';
import { deliver } from './catalog.mjs';
import { gateSpec, invocationChecks } from './completion-gate.mjs';
import { PermanentJobError } from './errors.mjs';
import { chmodNoFollow, claimFolder } from './files.mjs';
import { agentGit } from './git-access/identity.mjs';
import { grantSigningConfig } from './git-access/signing.mjs';
import { gpuEnv, gpuGrant, wantsGpu } from './gpu.mjs';
import { isIntegration, isSignedCandidate } from './integration-job.mjs';
import { resetAttempt } from './job-files.mjs';
import {
  agentEnv,
  setupSpec,
  writeAgentFiles,
  writeLaunchSpec,
} from './launch-files.mjs';
import { promptText } from './prompt.mjs';
import { removeTree } from './remove-tree.mjs';
import { repairWorkspace } from './repair-workspace.mjs';
import { parentReview, reviewCwd } from './review-export.mjs';
import { handedInstructions } from './review-instructions.mjs';
import { attemptScratch } from './review-scratch.mjs';
import { bestEffort } from './runtime.mjs';
import { instructionsFor, prepareSource } from './sources.mjs';
import { saveState } from './state.mjs';
import { identityOf } from './workspace-identity.mjs';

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
 * @param {string} provider - Job provider
 * @returns {{ command: string; permissionMode: 'default' | 'auto' | 'acceptEdits' | 'plan' | 'dontAsk' | 'bypassPermissions'; defaultEffort: 'low' | 'medium' | 'high' | 'xhigh' | 'max' | null; preferredModels: string[]; enabled: boolean; extraArgs: string[]; env: Record<string, string>; } | { command: string; sandbox: 'read-only' | 'workspace-write' | 'danger-full-access'; networkAccess: boolean; defaultEffort: 'low' | 'medium' | 'high' | null; preferredModels: string[]; enabled: boolean; extraArgs: string[]; env: Record<string, string>; } | { command: string; preferredModels: string[]; enabled: boolean; extraArgs: string[]; env: Record<string, string>; } | { command: string; allowRules: string[]; extraArgs: string[]; via: 'opencode' | 'cli' | 'auto'; model: string | null; preferredModels: string[]; enabled: boolean; env: Record<string, string>; } | { command: string; model: string | null; preferredModels: string[]; enabled: boolean; extraArgs: string[]; env: Record<string, string>; } | { enabled: boolean; model: string; preferredModels: string[]; extraArgs: string[]; env: Record<string, string>; } | { command: string; url: string; model: string | null; maxConcurrentJobs: number; preferredModels: string[]; enabled: boolean; extraArgs: string[]; env: Record<string, string>; serverUser?: string | null | undefined; } | { command: string; url: string; model: string | null; maxConcurrentJobs: number; preferredModels: string[]; enabled: boolean; extraArgs: string[]; env: Record<string, string>; serverUser?: string | null | undefined; }}
 * The settings for the provider selected by the job.
 */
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
      ...jobRoleQuery(job.kind, job.mode),
      model,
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
    () => removeTree(files.scratch)
  );
  const reviewExport = parentReview(item.state.job) && workspace.isGit;
  const scratch = reviewExport
    ? attemptScratch(files.scratch, item.state.attempt)
    : files.scratch;
  if (reviewExport) {
    workspace.instructions = await instructionsFor(runtime, workspace, project);
  } else {
    await mkdir(files.scratch, { recursive: true, mode: 0o700 });

    if (runtime.isolated) {
      await claimFolder(files.scratch, 0o770);
    }
  }

  if (hunkJob(item.state.job)) {
    await writeFileAtomic(
      files.prompt,
      item.state.job.prompt,
      runtime.isolated ? { mode: 0o640 } : {}
    );
    return { gpu, scratch, reviewExport };
  }
  await writePrompt(runtime, item, {
    scratch,
    project,
    workspace,
    commits,
    gpu,
  });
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
  if (hunkJob(item.state.job)) {
    return repairWorkspace(runtime.paths.job(item.id).scratch);
  }
  const grant = await runtime.git.grant(item, 'job');
  for (const note of grant.notes) {
    runtime.log.warn({ jobId: item.id }, note);
  }
  item.state.job.rebaseQueue = grant.rebaseQueue;
  item.state.job.checkedLater = grant.checkedLater;
  item.state.job.jobChecks = grant.jobChecks;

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
  item.state.timeoutMin = hunkJob(job)
    ? Math.min(3, all.swarm.jobTimeoutMin)
    : all.swarm.jobTimeoutMin;
  await saveState(runtime.paths, item);
  const detected = await runtime.detector.detect(job.provider, all.providers, {
    force: job.provider === 'claude' && all.security.gate.enabled,
  });
  item.state.model = chooseModel(item, all, detected);
  let project = job.project;
  if (!project) {
    project = await services.projects.get(job.projectId);
  }

  if (hunkJob(job)) {
    checkWorker(job, project, all);
  }
  const account = await selectAccount(runtime, item);
  item.state.accountId = account?.id ?? null;
  job.project = project;
  const { grant, workspace } = await gitWorkspace(runtime, item, project);
  if (job.restart) {
    workspace.repositoryIdentity = job.restart.repositoryIdentity;
  } else if (job.mode === 'rw' && workspace.isGit && !isFileProject(project)) {
    workspace.repositoryIdentity = await identityOf(
      runtime,
      project,
      workspace
    );
  }
  item.state.workspace = workspace;
  item.state.push =
    job.mode === 'rw' && pushesBranches(project, config.cluster.mode);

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

/** @param {ExecutorRuntime} runtime - The executor
 * @param {TrackedJob} item - Job to check
 * @param {ResolvedJob} resolved - Checkout and project
 * @param {Settings} all - Instance settings
 * @returns {Promise<{ gpu: GpuGrant | null | undefined; scratch: string; reviewExport: boolean; endpoint: AgentEndpoint | null; gate: string[] | null; invocation: Invocation; resume: string[]; completionGate: { commands: string[][]; root: string; resumeArgs: string[]; env: string[]; } | undefined; }>}
 * Launch inputs including the selected endpoint and any check or review setup.
 */
const prepareInvocation = async (runtime, item, resolved, all) => {
  const { workspace, project, account, detected } = resolved;
  const { job } = item.state;
  const adapter = getProvider(job.provider);
  const settings = providerSettings(all, job.provider);
  const { gpu, scratch, reviewExport } = await prepareScratch(runtime, item, {
    project,
    workspace,
    commits: adapter.canCommit?.(settings) ?? true,
  });
  let endpoint = null;
  if (!hunkJob(job)) {
    endpoint = await agentAccess(runtime, item, all.swarm.jobTimeoutMin);
  }
  const gate = await gateCommand(runtime, endpoint, job.provider);

  const files = runtime.paths.job(job.id);
  const checks = await invocationChecks(job, resolved, all);
  const options = {
    ...checks.permissions,
    reviewExport,
    instructionFiles: handedInstructions(workspace),
    cwd: reviewExport ? reviewCwd(workspace, scratch) : workspace.cwd,
    settings,
    allProviders: all.providers,
    model: item.state.model,
    effort: job.effort,
    mode: job.mode,
    promptFile: files.prompt,
    resultFile: reviewExport ? undefined : files.result,
    mcp: endpoint && { url: endpoint.mcpUrl, token: endpoint.token },
    gateCommand: gate,
    approvalTimeoutSec: all.messaging.approvals.timeoutSec,
    filesDir: files.dir,
    writableRoots: writableRootsOf(job, scratch, workspace),
    account,
    detected,
  };
  const invocation = adapter.buildExec(options);
  const resume =
    checks.commands.length || checks.continueWork || reviewExport
      ? adapter.buildExec({ ...options, sessionId: 'VESPIARY_RESUME_SESSION' })
          .args
      : [];
  const completionGate = checks.commands.length
    ? gateSpec(checks.commands, resume, runtime.baseEnv, workspace.root)
    : undefined;
  return {
    gpu,
    scratch,
    reviewExport,
    endpoint,
    gate,
    invocation,
    resume,
    completionGate,
  };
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
  await prepareJobDir(runtime, item);
  const all = await runtime.ctx.services.settings.getAll();
  const resolved = await resolveJob(runtime, item, all);
  const { account, workspace, project, detected, grant } = resolved;
  const {
    gpu,
    scratch,
    reviewExport,
    endpoint,
    gate,
    invocation,
    resume,
    completionGate,
  } = await prepareInvocation(runtime, item, resolved, all);
  const signing = await agentSigning(runtime, item, grant, all);
  item.state.hookCommands = commandsOf({ gateCommand: gate });
  if (!hunkJob(job)) {
    await deliver(runtime, item, invocation, detected?.version);
  }
  await writeAgentFiles(runtime, item, invocation);
  let setup = null;
  if (
    !hunkJob(job) &&
    !(
      isIntegration(job) &&
      (job.metadata.replayChange || isSignedCandidate(job)) &&
      !job.metadata.generateFrom
    )
  ) {
    setup = await setupSpec(runtime, { job, project, workspace });
  }
  item.state.guard = await runtime.workspaces.snapshot(workspace.commonDir);
  const spec = await writeLaunchSpec(runtime, item, {
    invocation,
    gate: completionGate,
    reviewResume: resume,
    workspace,
    setup,
    jobTimeoutMin: item.state.timeoutMin ?? all.swarm.jobTimeoutMin,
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

  const launchEnv = { ...env, ...gpuEnv(gpu) };
  if (!reviewExport && resume.length) {
    item.continuation = { env: launchEnv, spec, args: resume };
  }
  return { env: launchEnv, account, workspace };
};

/** @param {ExecutorRuntime} runtime - Worker
 * @param {TrackedJob} item - Active job
 * @param {{scratch:string,project:Project,workspace:Workspace,commits:boolean,gpu:GpuGrant|null|undefined}} input - Prompt context */
const writePrompt = async (
  runtime,
  item,
  { scratch, project, workspace, commits, gpu }
) => {
  const files = runtime.paths.job(item.id);
  const { memories } = runtime.ctx.services;
  let { context = '', suggestionScope } = item.state.job.agent ?? {};
  if (!item.state.job.agent) {
    context = await memories.context(item.state.job);
    suggestionScope = await memories.suggestionScope(item.state.job);
  }
  let issueData = item.state.job.agent?.issueData;
  if (!item.state.job.agent && item.state.job.links?.issues.length) {
    try {
      issueData = await runtime.ctx.services.issues.context(
        item.state.job,
        project
      );
    } catch {
      runtime.log.warn({ jobId: item.id }, 'Could not load issue context');
    }
  }
  const prompt = promptText(runtime.paths, {
    scratch,
    job: { ...item.state.job, prompt: context + item.state.job.prompt },
    project,
    workspace,
    push: item.state.push,
    commits,
    isolated: runtime.isolated,
    gpu,
    issueData,
    suggestionScope,
  });
  await writeFileAtomic(
    files.prompt,
    prompt,
    runtime.isolated ? { mode: 0o640 } : {}
  );
};
