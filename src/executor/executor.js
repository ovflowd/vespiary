import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";

import { getQueue, getUsage } from "../cluster/queue.js";
import { isVespiaryError, VespiaryError } from "../core/errors.js";
import { pathExists, readJson, readTail, writeFileAtomic, writeJsonAtomic } from "../core/fs.js";
import { localUrl } from "../core/net.js";
import { minimalEnv } from "../core/process.js";
import { every } from "../core/schedule.js";
import { CLI_ENTRY } from "../core/shell.js";
import { createDetector, getProvider, roleProblem } from "../providers/index.js";
import { writeInvocationFiles } from "../providers/shared.js";
import { accountCredential, accountHome } from "../providers/testers.js";
import { GATE_CONFIG_FILE, gateHookArgv } from "../security/gate.js";
import { signerGitConfig, writeSignProgram } from "../security/signer.js";
import { chmodNoFollow, readJsonFile, readTextFile } from "./files.js";
import { GIT_AUTH_ENV, gitConfigEnv, gitEnv } from "./git.js";
import { requestAgent, userId } from "./isolation.js";
import { launchWrapper, systemdAvailable, withUserRuntimeDir } from "./launcher.js";
import { isProcessAlive, signalGroup } from "./proc.js";
import { stateDir, stateFile } from "./state.js";
import { createWorkspaceManager, PermanentJobError } from "./workspace.js";
import { jobStatusSchema, LAUNCH_FILE, SETUP_MARKER, STOP_FILE } from "./wrapper.js";

/** @import { ModuleContext } from '../modules.js' */
/** @import { LeasedJob } from '../services/job-model.js' */
/** @import { Project } from '../services/projects.js' */
/** @import { AccountCredential } from '../providers/types.js' */
/** @import { Workspace, GuardSnapshot } from './workspace.js' */
/** @import { JobStatus, LaunchSpec, PidInfo } from './wrapper.js' */

const SUMMARY_CHARS = 500;
const SIGN_PROGRAM = "vespiary-sign";
const RATE_LIMIT = /rate.?limit|too many requests|\b429\b|usage limit|quota exceeded|overloaded/i;
const SETUP_TIMEOUT_MS = 30 * 60_000;
const SETTLE_ATTEMPTS = 8;
const NO_PID_GRACE_MS = 60_000;
/** Answers to recording a result that a retry would get again: a lost lease or job, a rejected request or token. */
const FINAL_SETTLE_ERRORS = new Set(["E_CONFLICT", "E_NOT_FOUND", "E_INVALID", "E_FORBIDDEN", "E_UNAUTHENTICATED"]);
/** An isolated job's own account home, in its job directory. */
const ACCOUNT_DIR = "account";
const LOGIN_FILE_MAX = 1024 * 1024;
/** Variables the setup command gets besides the minimal environment: never the agent's token or credentials. */
const SETUP_ENV = ["TMPDIR", "TMP", "TEMP", "GIT_TERMINAL_PROMPT", "VESPIARY_JOB_ID", "VESPIARY_PROJECT"];

/**
 * A leased job. On a satellite it also carries the primary's project and the agent access the primary minted
 * (C: `RemoteLeasedJob`).
 * @typedef {LeasedJob & { project?: Project, agent?: { token: string, mcpUrl: string, expiresAt: number | null } }}
 *   ExecJob
 */

/**
 * Persisted per job in the daemon's own `executor/<id>.json` (0600, outside everything an agent can write) so a
 * restarted daemon can pick the job up again. Holds the lease token, which is why it is deleted when the job ends.
 * @typedef {object} JobState
 * @property {ExecJob} job
 * @property {string} attempt          this launch: status and pid files of another one are ignored
 * @property {'preparing' | 'launched'} phase
 * @property {string | null} accountId
 * @property {string | null} model
 * @property {Workspace | null} workspace
 * @property {GuardSnapshot | null} guard
 * @property {boolean} push
 * @property {string | null} tokenId
 * @property {string[]} secretFiles   written with credentials (MCP config): removed at the end
 * @property {{ accountId: string, files: Record<string, string> } | null} lentLogin
 *   isolated: the login files copied into the job's own account home, by name, with the digest they had then
 * @property {number | null} timeoutAt  set when the agent starts (setup does not count)
 * @property {number} timeoutMin
 * @property {number | null} launchedAt
 * @property {'systemd' | 'detached' | 'isolated' | null} launcher
 * @property {boolean} usageRecorded
 */

/**
 * @typedef {object} Tracked
 * @property {string} id
 * @property {string} token
 * @property {JobState} state
 * @property {PidInfo | null} pid
 * @property {'cancelled' | 'timeout' | 'lost' | null} stopping
 * @property {boolean} signalled     the stop has been sent
 * @property {boolean} finishing
 * @property {boolean} settled       complete/fail went through: the lease is gone
 * @property {number} renewedAt      when the lease was last known to be ours (clock)
 * @property {NodeJS.Timeout | null} killTimer
 */

/**
 * @typedef {object} ExecutorOptions
 * @property {number} [pollMs]            how often to look for work (also on queue events)
 * @property {number} [heartbeatMs]
 * @property {number} [monitorMs]         how often running jobs are checked for exit
 * @property {number} [cancelGraceMs]     SIGTERM → SIGKILL
 * @property {number} [leaseTtlMs]        the queue's lease TTL: a job whose lease could not be renewed for most of
 *   it is stopped before another node can lease it
 * @property {number} [retryMs]           first delay when recording a result fails (doubles each time)
 * @property {(jobId: string, home: string) => string[]} [wrapperArgv]
 * @property {string | null} [apiUrl]     base URL agents use for MCP and the gate (default: derived from config)
 * @property {NodeJS.ProcessEnv} [env]    environment the job env is derived from
 * @property {number} [accountCooldownMs]
 * @property {{ socket: string, uid: number }} [isolation]  run jobs through this agent launcher, as this uid
 *   (default: `executor.agentUser` and `executor.agentSocket` from config.yaml)
 */

/**
 * @param {ModuleContext} ctx
 * @param {ExecutorOptions} [options]
 */
export function createExecutor(ctx, options = {}) {
  const { services, paths, nodeId, config, clock } = ctx;
  const log = ctx.log.child({ component: "executor" });
  const queue = getQueue(ctx);
  const usageSink = getUsage(ctx);
  const baseEnv = options.env ?? process.env;
  const pollMs = options.pollMs ?? 2000;
  const heartbeatMs = options.heartbeatMs ?? 15_000;
  const monitorMs = options.monitorMs ?? 1000;
  const cancelGraceMs = options.cancelGraceMs ?? 10_000;
  const leaseTtlMs = options.leaseTtlMs ?? 60_000;
  const retryMs = options.retryMs ?? 1000;
  // The lease can run out leaseTtlMs after the last renewal that went through was sent: the agent must be gone by
  // then (the grace, the kill, one monitor tick). A renewal never takes longer than a heartbeat period (the primary
  // client times heartbeats out sooner) and every tracked job is renewed at once, so one slow or failed renewal is
  // followed by another well before the fence.
  const fenceAfterMs = Math.max(2 * heartbeatMs, leaseTtlMs - cancelGraceMs - 2000 - monitorMs);
  const accountCooldownMs = options.accountCooldownMs ?? 15 * 60_000;
  const wrapperArgv =
    options.wrapperArgv ??
    ((/** @type {string} */ jobId, /** @type {string} */ home) => [
      process.execPath,
      CLI_ENTRY,
      "exec-wrapper",
      "--job",
      jobId,
      "--home",
      home,
    ]);
  const agentUser = config.executor.agentUser;
  /** @type {{ socket: string, user: string | null, uid: number | null } | null} */
  let isolation = null;
  if (options.isolation) isolation = { ...options.isolation, user: null };
  else if (agentUser) isolation = { socket: config.executor.agentSocket, user: agentUser, uid: null };
  const isolated = isolation !== null;
  const gitEnvironment = gitEnv({
    ...minimalEnv(baseEnv),
    ...Object.fromEntries(GIT_AUTH_ENV.flatMap((name) => (baseEnv[name] ? [[name, baseEnv[name]]] : []))),
  });
  const workspaces = createWorkspaceManager({ paths, env: gitEnvironment, log, isolated });
  const detector = createDetector({ env: baseEnv });

  /** @type {Map<string, Tracked>} */
  const tracked = new Map();
  /** Leases of a job whose previous attempt on this node is still stopping: launched once it is gone. */
  /** @type {Map<string, ExecJob>} */
  const deferred = new Map();
  /** @type {NodeJS.Timeout[]} */
  const timers = [];
  /** @type {(() => void)[]} */
  const unsubscribes = [];
  /** @type {Set<Promise<unknown>>} */
  const inflight = new Set();
  let running = false;
  let filling = false;
  // Nothing is leased until the jobs this node held are reattached (and, isolated, the agent launcher checks out).
  let ready = false;
  let readyFailures = 0;
  let readySkips = 0;
  let readying = false;
  /** Why the executor is not ready yet, for the status route (doctor); null once ready. */
  let notReady = /** @type {string | null} */ (null);
  /** @type {number | null} */
  let agentUid = null;
  /** @type {boolean | null} */
  let systemd = null;

  /**
   * @template T
   * @param {Promise<T>} promise
   * @returns {Promise<T>}
   */
  const track = (promise) => {
    inflight.add(promise);
    void promise
      .finally(() => inflight.delete(promise))
      .catch((error) => log.error({ err: error }, "executor task failed"));
    return promise;
  };

  /**
   * @param {number} ms
   * @param {() => Promise<void>} fn
   */
  const schedule = (ms, fn) => {
    timers.push(every(ms, fn, (error) => log.warn({ err: error }, "executor task failed")));
  };

  /** @param {Tracked} item */
  const saveState = (item) => writeJsonAtomic(stateFile(paths, item.id), item.state);

  /**
   * @param {string} what
   * @param {string} jobId
   * @param {() => Promise<unknown>} fn
   */
  const bestEffort = async (what, jobId, fn) => {
    try {
      await fn();
    } catch (error) {
      log.warn({ jobId, err: error }, `could not ${what}`);
    }
  };

  /**
   * git config for signed commits through the signer, or null when signing is off. The `gpg.ssh.program` wrapper is
   * (re)written each time so a moved socket or an upgraded install takes effect. It lives where an isolated agent can
   * run it too.
   * @param {{ enabled: boolean, socket: string, publicKey: string | null }} signing
   * @returns {Promise<[string, string][] | null>}
   */
  const signingConfig = async (signing) => {
    if (!signing.enabled || !signing.publicKey) return null;
    const dir = join(paths.home, "bin");
    const program = await writeSignProgram({ path: join(dir, SIGN_PROGRAM), socket: signing.socket });
    if (isolated) await chmodNoFollow(dir, 0o710);
    return signerGitConfig({ program, signingKey: `key::${signing.publicKey}` });
  };

  const capacity = async () => {
    const swarm = await services.settings.get("swarm");
    return config.cluster.capacity ?? swarm.maxConcurrentJobs;
  };

  /** Base URL of this node's API as seen by local agents, or null when it is not known (port 0, no publicUrl). */
  const apiUrl = async () => {
    if (options.apiUrl !== undefined) return options.apiUrl;
    const bound = ctx.url();
    if (bound) return bound;
    const { host, port } = config.listen;
    if (port) return localUrl(host, port);
    const instance = await services.settings.get("instance");
    return instance.publicUrl?.replace(/\/$/, "") ?? null;
  };

  /**
   * @param {Tracked} item
   * @param {LeasedJob} job
   * @param {string} provider
   * @returns {Promise<AccountCredential | null>}
   */
  const selectAccount = async (item, job, provider) => {
    let account;
    try {
      account = await services.accounts.pick(provider, { pinned: job.accountId, cooldownMs: accountCooldownMs });
    } catch (error) {
      // A pinned account that is disabled or belongs to another provider stays so on a retry.
      if (isVespiaryError(error) && (error.code === "E_CONFLICT" || error.code === "E_INVALID")) {
        throw new PermanentJobError(error.message);
      }
      throw error;
    }
    if (!account) return null;
    const credential = await accountCredential(services.accounts, paths.home, account);
    if (!isolated) return credential;
    return lendAccount(item, credential, getProvider(provider).loginFiles);
  };

  /**
   * Isolated, an agent never gets the account's own home: the orchestrator, the account tester and CLI logins run
   * there as the daemon, so a hook or MCP server an agent planted would run as the daemon too. The job gets a home of
   * its own holding only the provider's login files; `returnLogin` copies back the ones its CLI refreshed.
   * @param {Tracked} item
   * @param {AccountCredential} credential
   * @param {string[]} loginFiles
   * @returns {Promise<AccountCredential>}
   */
  const lendAccount = async (item, credential, loginFiles) => {
    const home = join(paths.job(item.id).dir, ACCOUNT_DIR);
    await bestEffort("clear the job's account home", item.id, () => rm(home, { recursive: true, force: true }));
    await mkdir(home, { recursive: true, mode: 0o700 });
    const owned = await chmodNoFollow(home, 0o2770);
    if (!owned) throw new Error(`${home} is not a directory of the daemon's`);
    /** @type {Record<string, string>} */
    const lent = {};
    for (const name of loginFiles) {
      const text = await readTextFile(join(credential.home, name), { maxBytes: LOGIN_FILE_MAX });
      if (text === null) continue;
      await writeFileAtomic(join(home, name), text, { mode: 0o660 });
      lent[name] = digest(text);
    }
    item.state.lentLogin = { accountId: credential.id, files: lent };
    await saveState(item);
    return { ...credential, home };
  };

  /**
   * The login files a job's CLI rewrote (a refreshed token) go back to the account's own home, if they still parse:
   * they are data to the CLIs that read them, never configuration.
   * @param {Tracked} item
   */
  const returnLogin = async (item) => {
    const lent = item.state.lentLogin;
    if (!lent) return;
    const home = join(paths.job(item.id).dir, ACCOUNT_DIR);
    for (const [name, before] of Object.entries(lent.files)) {
      const text = await readTextFile(join(home, name), { maxBytes: LOGIN_FILE_MAX });
      if (text === null || digest(text) === before || !isJsonObject(text)) continue;
      await writeFileAtomic(join(accountHome(paths.home, lent.accountId), name), text, { mode: 0o600 });
      log.info({ jobId: item.id, accountId: lent.accountId, file: name }, "kept the login a job refreshed");
    }
  };

  /**
   * @param {LeasedJob} job
   * @param {Project} project
   * @param {Workspace} workspace
   * @param {boolean} push
   */
  const promptText = (job, project, workspace, push) => {
    const files = paths.job(job.id);
    const lines = [
      `You are running Vespiary job ${job.id} ("${job.title}") in project ${project.name}.`,
      `- Work only inside ${workspace.cwd}.`,
      `- Scratch files go under $TMPDIR (${files.scratch}), never /tmp.`,
    ];
    if (workspace.commonDir) {
      lines.push(
        "- Git: never set GIT_DIR, GIT_WORK_TREE, GIT_COMMON_DIR or GIT_INDEX_FILE, not for tests and not for containers " +
          "(no -e GIT_DIR=...), and never run git config, update-ref, a shallow fetch or a checkout against the shared " +
          `repository ${workspace.commonDir}: a test fixture that inherits GIT_DIR writes into it.`,
      );
    }
    if (job.mode === "ro") {
      lines.push("- This is a read-only job: do not modify files. Your final message is the result.");
    } else if (workspace.branch) {
      lines.push(
        `- You are on branch ${workspace.branch}. Commit there or leave changes uncommitted: Vespiary commits whatever ` +
          `is left when you finish${push ? " and pushes the branch" : ""}. Do not push yourself.`,
      );
    }
    lines.push(
      "- Vespiary's MCP tools (when available): report_progress for short progress lines, post_request to ask the " +
        "orchestrator, request_approval before anything risky.",
      "- Finish with a short summary of what you did and anything left open.",
      "",
      "---",
      "",
      job.prompt,
    );
    return `${lines.join("\n")}\n`;
  };

  /**
   * @param {ExecJob} job
   * @param {JobState} state
   * @returns {Tracked}
   */
  const newItem = (job, state) => ({
    id: job.id,
    token: job.leaseToken,
    state,
    pid: null,
    stopping: null,
    signalled: false,
    finishing: false,
    settled: false,
    renewedAt: clock.now(),
    killTimer: null,
  });

  /**
   * The item is done on this node: its slot frees up, and a newer lease of the same job that waited for it starts.
   * @param {Tracked} item
   */
  const release = (item) => {
    clearTimeout(item.killTimer ?? undefined);
    if (tracked.get(item.id) === item) tracked.delete(item.id);
    const next = deferred.get(item.id);
    if (next && running && !tracked.has(item.id)) {
      deferred.delete(item.id);
      void track(launch(next));
    }
    if (running) void fill();
  };

  /** @param {Tracked} item */
  const cleanup = async (item) => {
    const files = paths.job(item.id);
    for (const file of item.state.secretFiles) {
      await bestEffort("remove a credentials file", item.id, () => rm(file, { force: true }));
    }
    if (item.state.lentLogin) {
      await bestEffort("remove the job's account home", item.id, () =>
        rm(join(files.dir, ACCOUNT_DIR), { recursive: true, force: true }),
      );
    }
    await bestEffort("remove the scratch directory", item.id, () =>
      rm(files.scratch, { recursive: true, force: true }),
    );
    await bestEffort("remove the job state", item.id, () => rm(stateFile(paths, item.id), { force: true }));
    const tokenId = item.state.tokenId;
    if (tokenId) await bestEffort("revoke the job token", item.id, () => services.tokens.revoke(tokenId));
    release(item);
  };

  /**
   * @param {Tracked} item
   * @param {unknown} error
   */
  const failPreparation = async (item, error) => {
    const permanent = error instanceof PermanentJobError;
    const message = /** @type {Error} */ (error)?.message ?? String(error);
    log.warn({ jobId: item.id, err: error }, permanent ? "job cannot run" : "job preparation failed");
    try {
      await queue.fail(item.id, item.token, { error: message, retryable: !permanent });
    } catch (failError) {
      log.warn({ jobId: item.id, err: failError }, "could not record the failure (lease lost?)");
    }
    await cleanup(item);
  };

  /**
   * A retry starts clean: the previous attempt's status, pidfile, result and stop request must not be read as this
   * one's. Its output and stderr are kept next to the new ones as `<file>.<attempt>`.
   * @param {ExecJob} job
   */
  const resetAttempt = async (job) => {
    const files = paths.job(job.id);
    for (const file of [files.status, files.pidfile, files.result, join(files.dir, STOP_FILE)]) {
      await rm(file, { force: true });
    }
    const previous = Math.max(1, job.attempts);
    for (const file of [files.output, files.stderr]) {
      const exists = await pathExists(file);
      if (exists) await rename(file, `${file}.${previous}`);
    }
  };

  /**
   * Everything an attempt needs before its wrapper starts. Runs as `preparing`: any failure fails the lease.
   * @param {Tracked} item
   */
  const prepare = async (item) => {
    const job = item.state.job;
    const files = paths.job(job.id);
    await mkdir(files.dir, { recursive: true, mode: 0o700 });
    // Isolated, the agent writes its status and output here; sticky, it cannot replace the daemon's files.
    if (isolated) await chmodNoFollow(files.dir, 0o1770);
    await resetAttempt(job);
    const all = await services.settings.getAll();
    const swarm = all.swarm;
    item.state.timeoutMin = swarm.jobTimeoutMin;
    await saveState(item);

    const adapter = getProvider(job.provider);
    const providerSettings = all.providers[/** @type {keyof typeof all.providers} */ (job.provider)];
    const model = job.model ?? /** @type {{ model?: string | null }} */ (providerSettings).model ?? null;
    item.state.model = model;
    const problem = roleProblem(job.provider, {
      role: job.kind === "review" ? "review" : "swarm",
      model,
      jobMode: job.mode,
      providers: all.providers,
    });
    if (problem) throw new PermanentJobError(problem);
    let project = job.project;
    if (!project) project = await services.projects.get(job.projectId);
    const detected = await detector.detect(job.provider, all.providers);
    const account = await selectAccount(item, job, job.provider);
    item.state.accountId = account?.id ?? null;

    const workspace = await workspaces.prepare(job, project);
    item.state.workspace = workspace;
    item.state.push =
      job.mode === "rw" &&
      (project.pushBranches || (config.cluster.mode !== "standalone" && project.sourceKind === "git"));
    // An isolated agent can leave entries the daemon may not remove; the wrapper clears them when it ends.
    await bestEffort("clear the scratch directory", job.id, () => rm(files.scratch, { recursive: true, force: true }));
    await mkdir(files.scratch, { recursive: true, mode: 0o700 });
    if (isolated) await chmodNoFollow(files.scratch, 0o770);
    const shared = isolated ? { mode: 0o640 } : {};
    await writeFileAtomic(files.prompt, promptText(job, project, workspace, item.state.push), shared);

    // A satellite's job comes with access to the primary's MCP; elsewhere this node mints a job-scoped token.
    let url;
    if (job.agent) url = job.agent.mcpUrl.replace(/\/mcp\/?$/, "");
    else url = await apiUrl();
    let agentToken = job.agent?.token ?? null;
    if (!agentToken && url) {
      const created = await services.tokens.create({
        label: `job ${job.id}`,
        role: "agent",
        ttl: swarm.jobTimeoutMin * 60_000 + 3_600_000,
        scope: `job:${job.id}`,
      });
      agentToken = created.token;
      item.state.tokenId = created.id;
      await saveState(item);
    }
    const security = await services.settings.get("security");
    const gateCommand =
      security.gate.enabled && url && agentToken
        ? gateHookArgv({ scope: "job", configFile: join(paths.home, GATE_CONFIG_FILE) })
        : null;
    if (gateCommand && isolated) await chmodNoFollow(join(paths.home, GATE_CONFIG_FILE), 0o640);
    // Commits the agent makes itself are signed the same way as the one the executor makes at the end.
    let signing = null;
    if (job.mode === "rw") signing = await signingConfig(all.executor.signing);
    const writableRoots = [files.scratch, ...(workspace.commonDir && job.mode === "rw" ? [workspace.commonDir] : [])];
    const invocation = adapter.buildExec({
      cwd: workspace.cwd,
      settings: providerSettings,
      allProviders: all.providers,
      model,
      mode: job.mode,
      promptFile: files.prompt,
      resultFile: files.result,
      mcp: url && agentToken ? { url: job.agent?.mcpUrl ?? `${url}/mcp`, token: agentToken } : null,
      gateCommand,
      approvalTimeoutSec: all.messaging.approvals.timeoutSec,
      filesDir: files.dir,
      writableRoots,
      account,
      detected,
    });
    const written = await writeInvocationFiles(invocation.files);
    item.state.secretFiles.push(...written.filter((path) => path.startsWith(files.dir)));
    await saveState(item);
    if (isolated) {
      for (const file of invocation.files) await chmodNoFollow(file.path, 0o660);
    }

    // Setup runs in the wrapper, as the agent's user: it runs the repository's code.
    const marker = await readTextFile(join(files.dir, SETUP_MARKER));
    const setupCommand = project.setupCommand;
    const setup =
      setupCommand && (workspace.created || marker !== setupCommand)
        ? {
            command: setupCommand,
            env: [...Object.keys(minimalEnv(baseEnv)), ...SETUP_ENV],
            timeoutMs: SETUP_TIMEOUT_MS,
          }
        : null;
    item.state.guard = await workspaces.snapshot(workspace.commonDir);

    /** @type {LaunchSpec} */
    const spec = {
      version: 1,
      jobId: job.id,
      attempt: item.state.attempt,
      provider: job.provider,
      parser: invocation.parser,
      model,
      command: invocation.command,
      args: invocation.args,
      cwd: workspace.cwd,
      stdin: invocation.stdin,
      // The executor enforces the timeout while it runs; the wrapper's own limit only matters while it is down.
      timeoutMs: swarm.jobTimeoutMin * 60_000 + 60_000,
      cancelGraceMs,
      shared: isolated,
      setup,
    };
    await writeJsonAtomic(join(files.dir, LAUNCH_FILE), spec, shared);
    const minimal = minimalEnv(baseEnv);
    /** @type {Record<string, string>} */
    let base;
    if (isolated) {
      base = { ...minimal, HOME: files.scratch };
      delete base.XDG_RUNTIME_DIR;
    } else {
      base = await withUserRuntimeDir(minimal);
    }
    // The agent's user does not own the worktree: git refuses it without safe.directory.
    const gitConfig = [
      ...(signing ?? []),
      ...(isolated ? [/** @type {[string, string]} */ (["safe.directory", "*"])] : []),
    ];
    /** @type {Record<string, string>} */
    const env = {
      ...base,
      TMPDIR: files.scratch,
      TMP: files.scratch,
      TEMP: files.scratch,
      GIT_TERMINAL_PROMPT: "0",
      VESPIARY_JOB_ID: job.id,
      VESPIARY_PROJECT: project.name,
      ...(url && agentToken ? { VESPIARY_URL: url, VESPIARY_TOKEN: agentToken } : {}),
      ...gitConfigEnv(gitConfig),
      ...invocation.env,
    };
    return { env, account, workspace };
  };

  /**
   * @param {ExecJob} job
   */
  const launch = async (job) => {
    const item = newItem(job, freshState(job));
    tracked.set(job.id, item);
    let prepared;
    let launcher;
    try {
      prepared = await prepare(item);
      launcher = await chooseLauncher(prepared.env);
      if (item.stopping) {
        log.info({ jobId: job.id, reason: item.stopping }, "job stopped before it started");
        await cleanup(item);
        return;
      }
      item.state.launcher = launcher;
      item.state.phase = "launched";
      item.state.launchedAt = clock.now();
      await saveState(item);
      item.pid = await startWrapper(item, launcher, prepared.env);
    } catch (error) {
      await failPreparation(item, error);
      return;
    }
    try {
      if (item.stopping) signalStop(item);
      await queue.markRunning(job.id, item.token, {
        pid: item.pid?.pid ?? null,
        branch: prepared.workspace.branch,
      });
      if (prepared.account) await services.accounts.markUsed(prepared.account.id);
      log.info({ jobId: job.id, provider: job.provider, launcher, pid: item.pid?.pid }, "job started");
    } catch (error) {
      if (isVespiaryError(error) && error.code === "E_CONFLICT") {
        stopJob(item, item.stopping ?? "lost");
      } else {
        log.warn({ jobId: job.id, err: error }, "job started, but recording it failed; monitoring it anyway");
      }
    }
  };

  /**
   * @param {Record<string, string>} env
   * @returns {Promise<'systemd' | 'detached' | 'isolated'>}
   */
  const chooseLauncher = async (env) => {
    if (isolated) return "isolated";
    const executor = await services.settings.get("executor");
    if (executor.launcher === "detached") return "detached";
    if (systemd === null) systemd = await systemdAvailable(env);
    if (executor.launcher === "systemd" && !systemd) {
      log.warn("executor.launcher is systemd but no user service manager is reachable; launching detached");
    }
    return systemd ? "systemd" : "detached";
  };

  /**
   * @param {Tracked} item
   * @param {'systemd' | 'detached' | 'isolated'} launcher
   * @param {Record<string, string>} env
   * @returns {Promise<PidInfo | null>}
   */
  const startWrapper = async (item, launcher, env) => {
    if (launcher === "isolated" && isolation) {
      const stopFile = join(paths.job(item.id).dir, STOP_FILE);
      let reply;
      try {
        reply = await requestAgent(isolation.socket, { op: "launch", jobId: item.id, env });
      } catch (error) {
        // The wrapper may have started without its reply getting through: it must not run next to a retry.
        await writeFileAtomic(stopFile, "no reply\n");
        throw error;
      }
      if (reply.uid !== agentUid) {
        ready = false;
        await writeFileAtomic(stopFile, "wrong user\n");
        throw new VespiaryError("E_UNAVAILABLE", `the agent launcher ran the job as uid ${reply.uid}, not ${agentUid}`);
      }
      return { pid: reply.pid, startTime: reply.startTime, attempt: item.state.attempt };
    }
    const files = paths.job(item.id);
    const started = await launchWrapper({
      jobId: item.id,
      argv: wrapperArgv(item.id, paths.home),
      env,
      cwd: files.dir,
      logFile: join(files.dir, "wrapper.log"),
      launcher: launcher === "systemd" ? "systemd" : "detached",
    });
    return waitForPid(item, started.pid);
  };

  /**
   * This attempt's pidfile, or null (missing, or left by another attempt).
   * @param {Tracked} item
   * @returns {Promise<PidInfo | null>}
   */
  const readPid = async (item) => {
    /** @type {PidInfo | null} */
    const info = await readJsonFile(paths.job(item.id).pidfile);
    if (!info || !Number.isInteger(info.pid)) return null;
    return info.attempt === undefined || info.attempt === item.state.attempt ? info : null;
  };

  /**
   * This attempt's status, or null (still running, or a late write by another attempt).
   * @param {Tracked} item
   * @returns {Promise<JobStatus | null>}
   */
  const readStatus = async (item) => {
    const raw = await readJsonFile(paths.job(item.id).status);
    const parsed = jobStatusSchema.safeParse(raw);
    if (!parsed.success) return null;
    const status = parsed.data;
    return status.attempt === undefined || status.attempt === item.state.attempt ? status : null;
  };

  /**
   * The detached launcher knows the pid at once; under systemd the wrapper reports it through its pidfile.
   * @param {Tracked} item
   * @param {number | null} pid
   * @returns {Promise<PidInfo | null>}
   */
  const waitForPid = async (item, pid) => {
    for (let tries = 0; tries < 200; tries += 1) {
      const info = await readPid(item);
      if (info && (pid === null || info.pid === pid)) return info;
      await new Promise((resolve) => {
        setTimeout(resolve, 50);
      });
    }
    return pid === null ? null : { pid, startTime: null };
  };

  /**
   * @param {Tracked} item
   * @param {JobStatus | null} status
   */
  const recordUsage = async (item, status) => {
    if (!status || item.state.usageRecorded) return;
    for (const [index, entry] of status.usage.entries()) {
      const row = {
        // A crash between recording and saving `usageRecorded` replays these with the same keys.
        key: `${item.id}:${item.state.attempt}:${index}`,
        jobId: item.id,
        provider: item.state.job.provider,
        accountId: item.state.accountId,
        model: entry.model ?? item.state.model,
        role: /** @type {const} */ ("swarm"),
        inputTokens: entry.inputTokens,
        outputTokens: entry.outputTokens,
        cacheReadTokens: entry.cacheReadTokens,
        cacheWriteTokens: entry.cacheWriteTokens,
        reasoningTokens: entry.reasoningTokens,
        costUsd: entry.costUsd,
      };
      await bestEffort("record usage", item.id, () => usageSink.record({ ...row, nodeId }));
    }
    // A restart that finishes the job again must not count it twice.
    item.state.usageRecorded = true;
    await saveState(item);
  };

  /**
   * @param {string} jobId
   * @param {string} text
   */
  const alert = (jobId, text) =>
    services.eventsLog
      .append("alert", { subject: { kind: "job", id: jobId }, data: { level: "warn", kind: "job", jobId, text } })
      .catch((error) => log.warn({ err: error }, "could not raise alert"));

  /**
   * Records the result (complete/fail), retrying what may pass on a later try: a primary's database blip comes back as
   * E_INTERNAL, not E_UNAVAILABLE. The heartbeat keeps the lease meanwhile. False when the daemon stops first: the
   * job stays on disk and the next start settles it.
   * @param {Tracked} item
   * @param {() => Promise<unknown>} call
   * @returns {Promise<boolean>}
   */
  const settle = async (item, call) => {
    for (let attempt = 1; ; attempt += 1) {
      try {
        await call();
        item.settled = true;
        return true;
      } catch (error) {
        const final = isVespiaryError(error) && FINAL_SETTLE_ERRORS.has(error.code);
        if (final || item.stopping === "lost" || attempt >= SETTLE_ATTEMPTS) throw error;
        if (!running) return false;
        log.warn({ jobId: item.id, err: error, attempt }, "could not record the job's result; retrying");
        await new Promise((resolve) => {
          setTimeout(resolve, Math.min(retryMs * 2 ** (attempt - 1), 30_000)).unref();
        });
        if (!running) return false;
      }
    }
  };

  /**
   * The wrapper is gone without a status: whatever it started may still run. SIGTERM to each process group, SIGKILL
   * after the grace. Isolated, the agent launcher's unit stops what its wrapper leaves behind.
   * @param {Tracked} item
   */
  const reap = async (item) => {
    if (isolated) return;
    const fromFile = await readPid(item);
    const info = fromFile ?? item.pid;
    if (!info) return;
    /** @type {[number, number | null | undefined][]} */
    const groups = [[info.pid, info.startTime]];
    if (info.agentPid) groups.push([info.agentPid, info.agentStartTime]);
    const alive = async () => {
      /** @type {number[]} */
      const out = [];
      for (const [pid, start] of groups) {
        const up = await isProcessAlive(pid, start);
        if (up) out.push(pid);
      }
      return out;
    };
    let left = await alive();
    if (left.length === 0) return;
    log.warn({ jobId: item.id, pids: left }, "the wrapper died without a status: stopping what it left running");
    for (const pid of left) signalGroup(pid, "SIGTERM");
    for (let waited = 0; waited < cancelGraceMs && left.length > 0; waited += 100) {
      await new Promise((resolve) => {
        setTimeout(resolve, 100);
      });
      left = await alive();
    }
    for (const pid of left) signalGroup(pid, "SIGKILL");
  };

  /**
   * The agent has exited (status.json written, or the process is gone): record, repair, commit, push, settle.
   * @param {Tracked} item
   */
  const finish = async (item) => {
    if (item.finishing) return;
    item.finishing = true;
    const files = paths.job(item.id);
    const { job, workspace } = item.state;
    let keep = false;
    /** @type {Record<string, unknown>} */
    const metadata = {};
    try {
      const status = await readStatus(item);
      if (!status) await reap(item);
      await bestEffort("return the job's login", item.id, () => returnLogin(item));
      await recordUsage(item, status);
      const findings = await workspaces.repair({
        commonDir: workspace?.commonDir ?? null,
        snapshot: item.state.guard,
        evidenceDir: files.dir,
        remote: workspace?.remote ?? false,
      });
      for (const finding of findings) await alert(item.id, `Job ${item.id}: ${finding}`);

      if (item.stopping === "cancelled" || item.stopping === "lost") {
        log.info({ jobId: item.id, reason: item.stopping }, "job stopped");
        return;
      }
      const result = status?.resultText ?? "";
      const summary = result.trim().slice(0, SUMMARY_CHARS) || null;
      const ok = status !== null && status.exitCode === 0 && !status.isError && item.stopping === null;
      Object.assign(metadata, {
        accountId: item.state.accountId,
        model: item.state.model,
        sessionId: status?.sessionId ?? null,
        launcher: item.state.launcher,
        worktree: workspace?.cwd ?? null,
      });
      if (ok) {
        if (workspace && job.mode === "rw") {
          const executorSettings = await services.settings.get("executor");
          const signing = await signingConfig(executorSettings.signing);
          const git = await workspaces.finalize({
            workspace,
            job,
            push: item.state.push,
            gitUser: executorSettings.gitUser,
            signing,
            pushEnv: gitEnvironment,
          });
          Object.assign(metadata, {
            commit: git.commit,
            commits: git.commits,
            committed: git.committed,
            pushed: git.pushed,
          });
          if (git.error) {
            metadata.gitError = git.error;
            await alert(item.id, `Job ${item.id} finished, but its branch was not saved: ${git.error}`);
          }
        }
        const done = await settle(item, () =>
          queue.complete(item.id, item.token, { exitCode: 0, resultSummary: summary, resultText: result, metadata }),
        );
        keep = !done;
        log.info({ jobId: item.id }, done ? "job succeeded" : "job succeeded; recording it is left to the next start");
        return;
      }
      const { text: stderrTail } = await readTail(files.stderr, 20, { maxBytes: 1024 * 1024 });
      const failure = describeFailure(item, status, stderrTail);
      const accountId = item.state.accountId;
      if (RATE_LIMIT.test(`${failure}\n${stderrTail}`) && accountId) {
        await bestEffort("mark the account rate limited", item.id, () =>
          services.accounts.setError(accountId, `rate limited: ${failure.slice(0, 300)}`),
        );
      }
      const done = await settle(item, () =>
        queue.fail(item.id, item.token, {
          error: failure,
          retryable: item.stopping !== "timeout" && status?.reason !== "spawn-error",
          exitCode: status?.exitCode ?? null,
        }),
      );
      keep = !done;
      log.warn({ jobId: item.id, error: failure }, "job failed");
    } catch (error) {
      if (isVespiaryError(error) && error.code === "E_CONFLICT") {
        log.warn({ jobId: item.id }, "lease lost while finishing; leaving the job to its new holder");
        if (metadata.committed || metadata.pushed) {
          await alert(
            item.id,
            `Job ${item.id} lost its lease while finishing, after its work was ${metadata.pushed ? "pushed" : "committed"}: ` +
              "its new holder may run it again on the same branch",
          );
        }
      } else {
        log.error({ jobId: item.id, err: error }, "finishing a job failed");
      }
    } finally {
      if (keep) release(item);
      else await cleanup(item);
    }
  };

  /**
   * @param {Tracked} item
   * @param {'cancelled' | 'timeout' | 'lost'} reason
   */
  const stopJob = (item, reason) => {
    if (item.stopping) return;
    item.stopping = reason;
    log.info({ jobId: item.id, reason }, "stopping job");
    if (!item.finishing) signalStop(item);
  };

  /**
   * Isolated, the daemon may not signal the agent's processes: it leaves a stop request the wrapper polls for (the
   * wrapper escalates to SIGKILL itself, and the unit's cgroup goes when the wrapper exits). Otherwise SIGTERM to the
   * wrapper (it forwards to the agent's group and writes the status), SIGKILL to both after the grace.
   * @param {Tracked} item
   */
  const signalStop = (item) => {
    if (item.signalled) return;
    if (isolated) {
      item.signalled = true;
      void bestEffort("leave a stop request", item.id, () =>
        writeFileAtomic(join(paths.job(item.id).dir, STOP_FILE), `${item.stopping}\n`),
      );
      return;
    }
    if (!item.pid) return;
    item.signalled = true;
    const { pid, startTime } = item.pid;
    void track(signalAlive(pid, startTime, "SIGTERM"));
    const kill = async () => {
      await signalAlive(pid, startTime, "SIGKILL");
      const info = await readPid(item);
      if (info?.agentPid) await signalAlive(info.agentPid, info.agentStartTime, "SIGKILL");
    };
    item.killTimer = setTimeout(() => void track(kill()), cancelGraceMs + 2000);
    item.killTimer.unref();
  };

  const monitor = async () => {
    const now = clock.now();
    for (const item of tracked.values()) {
      if (!item.settled && item.stopping !== "lost" && now - item.renewedAt > fenceAfterMs) {
        log.warn(
          { jobId: item.id, sinceMs: now - item.renewedAt },
          "lease not renewed in time: stopping the job before another node can take it",
        );
        stopJob(item, "lost");
      }
      if (item.finishing || item.state.phase !== "launched") continue;
      if (!item.pid?.agentPid) {
        const info = await readPid(item);
        if (info) item.pid = info;
      }
      if (!item.pid) {
        if (now - (item.state.launchedAt ?? now) > NO_PID_GRACE_MS) void track(finish(item));
        continue;
      }
      if (item.stopping) signalStop(item);
      if (item.state.timeoutAt === null && item.pid.agentPid) {
        item.state.timeoutAt = now + item.state.timeoutMin * 60_000;
        await saveState(item);
      }
      const status = await readStatus(item);
      if (status) {
        void track(finish(item));
        continue;
      }
      const alive = await isProcessAlive(item.pid.pid, item.pid.startTime);
      if (!alive) {
        void track(finish(item));
        continue;
      }
      if (!item.stopping && item.state.timeoutAt !== null && now > item.state.timeoutAt) stopJob(item, "timeout");
    }
  };

  /** @param {Tracked} item */
  const renew = async (item) => {
    const sentAt = clock.now();
    try {
      await queue.heartbeat(item.id, item.token);
      item.renewedAt = sentAt;
    } catch (error) {
      if (item.settled) return;
      if (isVespiaryError(error) && error.code === "E_CONFLICT") {
        log.warn({ jobId: item.id }, "lease lost: stopping the job");
        stopJob(item, item.stopping === "cancelled" ? "cancelled" : "lost");
      } else {
        log.warn({ jobId: item.id, err: error }, "heartbeat failed");
      }
    }
  };

  /**
   * @param {string} id
   * @param {ExecJob} job
   */
  const renewDeferred = async (id, job) => {
    try {
      await queue.heartbeat(id, job.leaseToken);
    } catch (error) {
      if (isVespiaryError(error) && error.code === "E_CONFLICT") deferred.delete(id);
      else log.warn({ jobId: id, err: error }, "heartbeat failed");
    }
  };

  const heartbeat = async () => {
    const items = [...tracked.values()].filter((item) => !item.settled && item.stopping !== "lost");
    await Promise.all([
      ...items.map((item) => renew(item)),
      ...[...deferred].map(([id, job]) => renewDeferred(id, job)),
    ]);
  };

  const fill = async () => {
    if (filling || !running || !ready) return;
    filling = true;
    try {
      const limit = await capacity();
      while (tracked.size + deferred.size < limit) {
        if (!running) break;
        const job = await queue.lease({ nodeId, capacity: limit, labels: config.cluster.labels });
        if (!job) break;
        if (tracked.has(job.id)) {
          log.info({ jobId: job.id }, "job leased again while its previous attempt is stopping: starting it after");
          deferred.set(job.id, job);
          continue;
        }
        void track(launch(job));
      }
    } catch (error) {
      log.warn({ err: error }, "leasing failed");
    } finally {
      filling = false;
    }
  };

  /**
   * @param {string} jobId
   * @returns {Promise<JobState | null>}
   */
  const loadState = async (jobId) => {
    /** @type {JobState | null} */
    const state = await readJson(stateFile(paths, jobId), null);
    return state;
  };

  /**
   * A job this node held when the daemon stopped. Alive ones are monitored again, finished ones are settled, and ones
   * that died without a status are failed (retryable). State left by an earlier lease of the job is stopped first.
   * @param {ExecJob} job
   */
  const adopt = async (job) => {
    const state = await loadState(job.id);
    if (state && state.job.leaseToken !== job.leaseToken) {
      log.warn({ jobId: job.id }, "the job was leased again while the daemon was down: stopping the old attempt");
      deferred.set(job.id, job);
      await stopStale(state);
      return;
    }
    if (state) state.job = { ...state.job, ...job };
    const item = newItem(job, state ?? freshState(job));
    tracked.set(job.id, item);
    if (!state || state.phase !== "launched") {
      await failPreparation(item, new Error("the daemon stopped while the job was being prepared"));
      return;
    }
    item.pid = await readPid(item);
    const status = await readStatus(item);
    let alive = false;
    if (item.pid) alive = await isProcessAlive(item.pid.pid, item.pid.startTime);
    if (status || !alive) {
      void track(finish(item));
      return;
    }
    const sentAt = clock.now();
    try {
      await queue.heartbeat(job.id, item.token);
      item.renewedAt = sentAt;
      if (job.state === "leased") {
        await queue.markRunning(job.id, item.token, {
          pid: item.pid?.pid ?? null,
          branch: state.workspace?.branch ?? null,
        });
      }
      log.info({ jobId: job.id, pid: item.pid?.pid }, "reattached to running job");
    } catch (error) {
      log.warn({ jobId: job.id, err: error }, "lease lost while the daemon was down: stopping the orphan");
      stopJob(item, "lost");
    }
  };

  /**
   * Stops what is left of an attempt this node no longer holds a lease for, and cleans up after it.
   * @param {JobState} state
   */
  const stopStale = async (state) => {
    const item = newItem(state.job, state);
    tracked.set(item.id, item);
    if (state.phase !== "launched") {
      await cleanup(item);
      return;
    }
    item.pid = await readPid(item);
    stopJob(item, "lost");
  };

  /**
   * After a restart: jobs this node held, and attempts whose lease went elsewhere while the daemon was down (another
   * node reclaimed them, or they were cancelled): their agents must not keep running.
   */
  const reattach = async () => {
    /** @type {ExecJob[]} */
    const jobs = await queue.leasedBy(nodeId);
    const held = new Set(jobs.map((job) => job.id));
    for (const job of jobs) {
      if (tracked.has(job.id) || deferred.has(job.id)) continue;
      await bestEffort("reattach to the job", job.id, () => adopt(job));
    }
    const names = await readdir(stateDir(paths)).catch(() => []);
    for (const name of names) {
      const jobId = name.replace(/\.json$/, "");
      if (held.has(jobId) || tracked.has(jobId) || !name.endsWith(".json")) continue;
      const state = await loadState(jobId);
      if (!state) continue;
      log.warn({ jobId }, "this node no longer holds the job: stopping what is left of it");
      await bestEffort("stop the orphaned job", jobId, () => stopStale(state));
    }
  };

  /** Isolated: the reason jobs cannot run as the agent user yet, or null when everything checks out. */
  const isolationProblem = async () => {
    if (!isolation) return null;
    if (isolation.uid === null && isolation.user !== null) {
      const uid = await userId(isolation.user);
      if (uid === null) return `executor.agentUser ${isolation.user} does not exist`;
      if (uid === 0 || uid === process.getuid?.()) {
        return `executor.agentUser must be an unprivileged user other than the daemon's own (${isolation.user})`;
      }
      agentUid = uid;
    } else {
      agentUid = isolation.uid;
    }
    let reply;
    try {
      reply = await requestAgent(isolation.socket, { op: "probe" });
    } catch (error) {
      return /** @type {Error} */ (error).message;
    }
    if (reply.uid !== agentUid) {
      return `the agent launcher at ${isolation.socket} runs as uid ${reply.uid}, not as the agent user (${agentUid})`;
    }
    for (const dir of [paths.home, paths.jobsDir, paths.worktreesDir, paths.reposDir]) {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await chmodNoFollow(dir, 0o710);
    }
    await mkdir(stateDir(paths), { recursive: true, mode: 0o700 });
    // The agent's group can now enter the home: what only the daemon may read must not be open to the group, even
    // where a umask of 0007 created it so (SQLite gives its -wal and -shm files the database's mode).
    const store =
      config.store.driver === "sqlite" ? [config.store.url, `${config.store.url}-wal`, `${config.store.url}-shm`] : [];
    const key = "file" in config.masterKey ? [config.masterKey.file] : [];
    for (const file of [...key, ...store, config.configFile, paths.nodeId]) await chmodNoFollow(file, 0o600);
    await chmodNoFollow(stateDir(paths), 0o700);
    await chmodNoFollow(paths.run, 0o700);
    const probe = join(paths.jobsDir, `.umask-${randomUUID()}`);
    await mkdir(probe, { mode: 0o770 });
    const mode = await stat(probe).then((info) => info.mode);
    await rm(probe, { recursive: true, force: true });
    if ((mode & 0o070) !== 0o070) {
      return "the daemon's umask takes group access away from what agents need to write: run it with UMask=0007";
    }
    return null;
  };

  const becomeReady = async () => {
    const problem = await isolationProblem();
    if (problem) throw new VespiaryError("E_UNAVAILABLE", problem);
    await reattach();
    ready = true;
    readyFailures = 0;
    notReady = null;
    log.info({ isolated }, "executor ready");
  };

  /** Tries to get ready, backing off (in poll ticks) while the queue, the primary or the agent launcher is away. */
  const tryReady = async () => {
    if (readying) return;
    if (readySkips > 0) {
      readySkips -= 1;
      return;
    }
    readying = true;
    try {
      await becomeReady();
    } catch (error) {
      readyFailures += 1;
      readySkips = Math.min(2 ** readyFailures, 30) - 1;
      notReady = /** @type {Error} */ (error).message;
      log.warn({ err: error, failures: readyFailures }, "executor not ready: no jobs are leased until it is");
    } finally {
      readying = false;
    }
  };

  const tick = async () => {
    if (ready) await fill();
    else await tryReady();
  };

  return {
    async start() {
      if (running) return;
      running = true;
      for (const pattern of ["job.queued", "job.requeued", "settings.changed", "node.draining"]) {
        unsubscribes.push(ctx.events.on(pattern, () => void fill()));
      }
      unsubscribes.push(
        ctx.events.on("job.cancelled", (event) => {
          const id = String(event.data.jobId ?? event.subjectId);
          deferred.delete(id);
          const item = tracked.get(id);
          if (item) stopJob(item, "cancelled");
        }),
      );
      schedule(pollMs, tick);
      schedule(heartbeatMs, heartbeat);
      schedule(monitorMs, monitor);
      await tryReady();
      if (ready) void fill();
    },

    /** Stops scheduling. Running agents keep running and are reattached by the next start. */
    async stop() {
      running = false;
      ready = false;
      for (const timer of timers.splice(0)) clearInterval(timer);
      for (const unsubscribe of unsubscribes.splice(0)) unsubscribe();
      await Promise.race([
        Promise.allSettled(inflight),
        new Promise((resolve) => {
          setTimeout(resolve, 8000).unref();
        }),
      ]);
      for (const item of tracked.values()) clearTimeout(item.killTimer ?? undefined);
      tracked.clear();
      deferred.clear();
    },

    /** Snapshot for the status route and the metrics module. */
    async status() {
      const limit = await capacity();
      return {
        nodeId,
        ready,
        notReady,
        capacity: limit,
        launcher: isolated ? "isolated" : systemd === null ? null : systemd ? "systemd" : "detached",
        jobs: [...tracked.values()].map((item) => ({
          id: item.id,
          provider: item.state.job.provider,
          phase: item.state.phase,
          pid: item.pid?.pid ?? null,
          agentPid: item.pid?.agentPid ?? null,
          stopping: item.stopping,
          worktree: item.state.workspace?.cwd ?? null,
          launcher: item.state.launcher,
        })),
        deferred: [...deferred.keys()],
      };
    },

    /** Runs one scheduling pass now (tests, `job.queued` bursts). */
    poke: tick,
    /** Checks running jobs now (tests). */
    check: monitor,
    beat: heartbeat,
  };
}

/**
 * Signals a process group only while its leader is still the process a pidfile named: a pid can outlive its process
 * (a reboot, a long downtime) and by now lead someone else's group.
 * @param {number} leader
 * @param {number | null | undefined} leaderStart
 * @param {NodeJS.Signals} signal
 */
async function signalAlive(leader, leaderStart, signal) {
  const alive = await isProcessAlive(leader, leaderStart);
  if (alive) signalGroup(leader, signal);
}

/** @param {string} text */
function digest(text) {
  return createHash("sha256").update(text).digest("hex");
}

/** @param {string} text */
function isJsonObject(text) {
  try {
    const value = JSON.parse(text);
    return typeof value === "object" && value !== null && !Array.isArray(value);
  } catch {
    return false;
  }
}

/**
 * @param {ExecJob} job
 * @returns {JobState}
 */
function freshState(job) {
  return {
    job,
    attempt: randomUUID(),
    phase: "preparing",
    accountId: null,
    model: job.model ?? null,
    workspace: null,
    guard: null,
    push: false,
    tokenId: null,
    secretFiles: [],
    lentLogin: null,
    timeoutAt: null,
    timeoutMin: 0,
    launchedAt: null,
    launcher: null,
    usageRecorded: false,
  };
}

/**
 * @param {Tracked} item
 * @param {JobStatus | null} status
 * @param {string} stderrTail
 */
function describeFailure(item, status, stderrTail) {
  const tail = stderrTail.trim().split("\n").slice(-5).join("\n").slice(0, 1500);
  if (item.stopping === "timeout") return `timed out after ${item.state.timeoutMin} min (swarm.jobTimeoutMin)`;
  if (!status) {
    return `the agent process died without writing a status (crash, OOM or reboot)${tail ? `: ${tail}` : ""}`;
  }
  if (status.reason === "spawn-error") return status.error ?? "could not start the agent";
  if (status.reason === "setup-error") return `${status.error ?? "the setup command failed"}${tail ? `: ${tail}` : ""}`;
  const parts = [];
  if (status.isError) parts.push("the agent reported an error");
  if (status.exitCode !== null && status.exitCode !== 0) parts.push(`exit code ${status.exitCode}`);
  if (status.signal) parts.push(`killed by ${status.signal}`);
  if (status.error) parts.push(status.error);
  if (tail) parts.push(tail);
  return parts.join(": ") || "the agent failed";
}

/** @typedef {ReturnType<typeof createExecutor>} Executor */
