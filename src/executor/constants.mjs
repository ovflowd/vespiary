import { MINUTE_MS } from '#core/constants.mjs';

/** Defaults for the executor's timing options (see `ExecutorOptions`). */
export const EXECUTOR_DEFAULTS = Object.freeze({
  pollMs: 2000,
  heartbeatMs: 15_000,
  monitorMs: 1000,
  cancelGraceMs: 10_000,
  // A primary that sends no duration still grants one minute.
  leaseTtlMs: MINUTE_MS,
  retryMs: 1000,
  accountCooldownMs: 15 * MINUTE_MS,
});

/**
 * Time a stopped wrapper gets past its grace before it is killed, also kept
 * free before the lease runs out.
 */
export const KILL_SLACK_MS = 2000;

/**
 * How long `stop()` waits for in-flight work before it lets go of the tracked
 * jobs.
 */
export const STOP_DRAIN_MS = 8000;

/** The most poll ticks a failed attempt to get ready backs off for. */
export const READY_BACKOFF_MAX_TICKS = 30;

/** Launches that fail in a row before a node stops leasing: one or two can be
 * a job's own doing. */
export const LAUNCH_FAILURE_LIMIT = 3;

/**
 * A launched job whose wrapper never wrote a pidfile within this is treated as
 * gone.
 */
export const NO_PID_GRACE_MS = 60_000;

/**
 * The nice value of a job, about a tenth of the weight of a program at 0. It
 * counts within a control group: against the daemon in a container, or for
 * detached jobs. `JOBS_CPU_WEIGHT` is the same share between control groups.
 */
export const JOB_NICE = 10;

/**
 * The CPU weight of the slice above all jobs, where other programs have 100. It
 * is not `idle`: the launcher starts in that slice too, and on a busy machine
 * it would not answer in time.
 */
export const JOBS_CPU_WEIGHT = 10;

/** How the pidfile of a just-started wrapper is waited for. */
export const PID_WAIT = Object.freeze({ tries: 200, intervalMs: 50 });

/**
 * How long an isolated job's processes may take to end by themselves before
 * they are killed: the wrapper's own grace, its last work as the agent user
 * and the 30 s systemd gives what is left in the unit. Later tries come as far
 * apart.
 */
export const END_GRACE_MS = MINUTE_MS;

/** How soon, and at most how rarely, a job that ends is looked at again. */
export const END_POLL = Object.freeze({ firstMs: 5, maxMs: 500 });

/** What a wrapper that wrote its status needs to exit, before it is told to. */
export const EXIT_SLACK_MS = 2000;

/** What killed processes may take to be gone, before the owner is told. */
export const KILLED_SLACK_MS = 3000;

/** How the agent launcher kills a control group: 5 s in all. */
export const KILL_ROUNDS = 500;
export const KILL_ROUND_MS = 10;

/** Where the owner changes the agent launcher's unit. */
export const AGENT_DROP_INS = '/etc/systemd/system/vespiary-agent@.service.d';

/**
 * How often the processes a dead wrapper left are checked while they get their
 * grace.
 */
export const REAP_POLL_MS = 100;

/**
 * How many times recording a result is tried, and the longest wait between
 * tries.
 */
export const SETTLE_ATTEMPTS = 8;
export const SETTLE_MAX_DELAY_MS = 30_000;

/**
 * Answers to recording a result that a retry would get again: a lost lease or
 * job, a rejected request or token.
 */
export const FINAL_SETTLE_ERRORS = new Set([
  'E_CONFLICT',
  'E_NOT_FOUND',
  'E_INVALID',
  'E_FORBIDDEN',
  'E_UNAUTHENTICATED',
]);

/** Start of the error of work that has to follow its target. */
export const STALE_BASE = 'blocked: stale base';
export const STDERR_TAIL = Object.freeze({
  lines: 20,
  maxBytes: 1024 * 1024,
});
export const FAILURE_TAIL = Object.freeze({ lines: 5, chars: 1500 });
export const RATE_LIMIT_NOTE_CHARS = 300;

/**
 * The providers the leader last alerted about as exhausted, with their first
 * reset, so each episode raises one alert and one clear alert.
 */
export const EXHAUSTED_KV = Object.freeze({
  namespace: 'executor',
  key: 'exhaustedProviders',
});

/** A job token outlives the job's timeout by this much. */
export const TOKEN_TTL_SLACK_MS = 60 * MINUTE_MS;

/**
 * The wrapper's own timeout runs this much past the job's, which the executor
 * enforces while it runs.
 */
export const WRAPPER_TIMEOUT_SLACK_MS = MINUTE_MS;

export const SETUP_TIMEOUT_MS = 30 * MINUTE_MS;

/**
 * Variables the setup command gets besides the minimal environment: never the
 * agent's token or credentials.
 */
export const SETUP_ENV = [
  'TMPDIR',
  'TMP',
  'TEMP',
  'GIT_TERMINAL_PROMPT',
  'VESPIARY_JOB_ID',
  'VESPIARY_PROJECT',
];

export const SIGN_PROGRAM = 'vespiary-sign';

/** An isolated job's own account home, in its job directory. */
export const FIX_ACCOUNT_DIR = 'fix-account';
export const ACCOUNT_DIR = 'account';

/** How the error of a job starts whose login was refused after a renewal. */
export const LOGIN_RENEWED =
  "the account's login was renewed while the job ran, so it runs again: ";

/** Permission bits of a mode, without the file type. */
export const PERMISSION_BITS = 0o7777;

/**
 * Group rwx plus setgid, so new entries in a shared directory keep the group.
 */
export const SHARED_DIR_BITS = 0o2070;

/** The owner's read and write bits, which `shareTree` copies to the group. */
export const OWNER_RW_BITS = 0o600;

/** Shifts owner permission bits onto the group ones. */
export const OWNER_TO_GROUP_SHIFT = 3;

export const LAUNCH_FILE = 'launch.json';
/**
 * Written by the daemon to stop a job whose processes it may not signal (they
 * run as the agent user).
 */
export const STOP_FILE = 'stop';
/** Holds the setup command once it has succeeded in the job's worktree. */
export const SETUP_MARKER = 'setup.done';
export const WRAPPER_LOG_FILE = 'wrapper.log';
export const STATUS_ERROR_MAX = 2000;
export const STOP_POLL_MS = 1000;
/** How often what an agent wrote to stderr goes to its log. */
export const STDERR_POLL_MS = 100;
export const DEFAULT_CANCEL_GRACE_MS = 10_000;

export const DEFAULT_AGENT_SOCKET = '/run/vespiary-agent/launch.sock';
export const AGENT_LINE_MAX_BYTES = 1024 * 1024;
/** Beside the agent launcher's socket, in the folder no job's unit sees. */
export const REVIEW_SOCKET_NAME = 'review.sock';
/** How many paths a launcher names when asked what its user sees. */
export const LAUNCHER_NAMES_MAX = 64;
export const AGENT_REQUEST_TIMEOUT_MS = 30_000;

/**
 * Variables the agent unit sets for itself that its jobs get over the
 * daemon's: only that unit knows where the agent user's own services listen,
 * such as its rootless Docker, and the daemon's environment never has them.
 */
export const LAUNCHER_ENV = Object.freeze(['DOCKER_HOST']);

/**
 * systemd-run flags (systemd-run(1)): `--setenv=NAME` without a value copies
 * NAME from systemd-run's own environment, which keeps credentials off the
 * command line.
 */
export const SYSTEMD_RUN_FLAGS = Object.freeze({
  user: '--user',
  unit: '--unit',
  collect: '--collect',
  quiet: '--quiet',
  workingDirectory: '--working-directory',
  setenv: '--setenv',
});
export const SYSTEMD_PROBE_TIMEOUT_MS = 5000;
export const SYSTEMD_RUN_TIMEOUT_MS = 30_000;
export const COMMAND_PROBE_TIMEOUT_MS = 5000;
/** How much of bwrap's stderr the sandbox probe passes on. */
export const SANDBOX_PROBE_STDERR_MAX = 2000;

/** `CLK_TCK` and the page size when getconf cannot tell. */
export const SYSTEM_DEFAULTS = Object.freeze({
  clockTicks: 100,
  pageSize: 4096,
});

/**
 * Variables git itself needs for authenticated pushes and fetches; kept when
 * the rest of the env is reduced.
 */
export const GIT_AUTH_ENV = [
  'SSH_AUTH_SOCK',
  'GIT_SSH_COMMAND',
  'GIT_SSH',
  'GIT_ASKPASS',
  'SSH_ASKPASS',
];

/**
 * Git takes history and objects from the objects themselves, not from the
 * indexes beside them: jobs can write those, and Git does not check them
 * against the objects.
 */
export const REAL_OBJECTS = Object.freeze(
  /** @type {[string, string][]} */ ([
    ['core.commitGraph', 'false'],
    ['core.multiPackIndex', 'false'],
  ])
);

/** The same as options of a git command. */
export const REAL_OBJECTS_ARGS = Object.freeze(
  REAL_OBJECTS.flatMap(([key, value]) => ['-c', `${key}=${value}`])
);

/**
 * Git does not flush loose objects or refs to the disk by default, so a machine
 * that stops can leave them empty, and every later fetch fails on them. `all`
 * names every component, so this lowers no stricter setting of a person's own.
 */
export const DURABLE_WRITES = Object.freeze(
  /** @type {[string, string][]} */ ([
    ['core.fsync', 'all'],
    ['core.fsyncMethod', 'fsync'],
  ])
);

/** The same as options of a git command. */
export const DURABLE_WRITES_ARGS = Object.freeze(
  DURABLE_WRITES.flatMap(([key, value]) => ['-c', `${key}=${value}`])
);

/**
 * Set for every command in Git's sandbox, before its own settings. Work in the
 * background would end with it.
 */
export const JAIL_GIT_DEFAULTS = Object.freeze([
  ...[
    'core.hooksPath=/dev/null',
    'core.fsmonitor=false',
    'core.splitIndex=false',
    'rerere.enabled=false',
    'maintenance.auto=false',
    'gc.auto=0',
    'branch.autoSetupMerge=false',
  ].flatMap(pair => ['-c', pair]),
  ...REAL_OBJECTS_ARGS,
  ...DURABLE_WRITES_ARGS,
]);

/**
 * git options for commands the daemon runs where an agent can write: no hooks,
 * no fsmonitor command, no replaced commits, no recorded conflict resolutions,
 * and nothing from `REAL_OBJECTS`' indexes.
 */
export const HARDENED_GIT = [
  '-c',
  'core.hooksPath=/dev/null',
  // For submodules, the user of the daemon can have set the opposite.
  '-c',
  'submodule.recurse=false',
  '-c',
  'diff.submodule=short',
  // New files always count, whatever the index says.
  '-c',
  'core.untrackedCache=false',
  '-c',
  'core.fsmonitor=false',
  '-c',
  'core.useReplaceRefs=false',
  '-c',
  'rerere.enabled=false',
  ...REAL_OBJECTS_ARGS,
];

/**
 * Keys a job must never change in the shared repository config: identity,
 * remotes and groups of them, and whatever could redirect or authenticate the
 * Git commands of later jobs (URL rewrites, protocol and http settings,
 * includes, credential helpers). A changed remote or rewrite would also make
 * the daemon refuse to push their work.
 */
export const PROTECTED_CONFIG =
  /^(user|core|remotes?|commit|url|protocol|http|include|includeif|credential)\./;

/**
 * Environment for reading a clone without the network. Git before 2.45 does
 * not know the second variable, and downloads what a partial clone left out.
 */
export const OFFLINE_GIT = Object.freeze({
  GIT_ALLOW_PROTOCOL: 'none',
  GIT_NO_LAZY_FETCH: '1',
});

/**
 * Where the docs say what an owner checks before Git runs by hand in a folder
 * that jobs write. Messages name this place and give no Git command for it:
 * such a command would run as the person, on what a job left there. A whole
 * address, because the package does not hold the page, and the section in words,
 * because alerts lose what follows the `#` of an address.
 */
export const OWN_GIT =
  '"Your own commands where jobs write" in https://github.com/ovflowd/vespiary/blob/main/docs/security.md';

export const DEFAULT_GIT_EMAIL = 'vespiary@localhost';
export const GIT_ERROR_MAX = 2000;

export const GIT_TIMEOUTS = Object.freeze({
  default: 2 * MINUTE_MS,
  clone: 30 * MINUTE_MS,
  fetch: 15 * MINUTE_MS,
  worktreeAdd: 15 * MINUTE_MS,
  commit: 5 * MINUTE_MS,
  push: 10 * MINUTE_MS,
  unshallow: 30 * MINUTE_MS,
});

/**
 * Fields proc(5) lists before `starttime`, which every parsed stat line must
 * reach.
 */
export const STAT_FIELDS = 22;

/** The image the GPU probe runs; any glibc image works for both vendors. */
export const GPU_PROBE_IMAGE = 'ubuntu:24.04';
/** Pulling the probe image the first time can take a while. */
export const GPU_PROBE_TIMEOUT_MS = 180_000;
/** How much of docker's output the GPU probe passes on. */
export const GPU_PROBE_OUTPUT_MAX = 2000;
/** The device nodes that show a vendor's driver is loaded, in check order. */
export const GPU_DEVICES = Object.freeze(
  /** @type {const} */ ([
    ['nvidia', '/dev/nvidiactl'],
    ['amd', '/dev/kfd'],
  ])
);
/** The `docker run` flags that give a container each vendor's GPUs. */
export const DOCKER_GPU_ARGS = Object.freeze({
  nvidia: Object.freeze(['--gpus', 'all']),
  // ROCm's documented minimum. The groups that own the devices are added by
  // gid (amdDeviceGids): images rarely define `render`, and docker refuses a
  // group name the image lacks.
  amd: Object.freeze(['--device', '/dev/kfd', '--device', '/dev/dri']),
});
/** The group AMD containers get when the devices' groups can't be read. */
export const AMD_FALLBACK_GROUP = 'video';
/** Where AMD's render nodes live; each `renderD*` in it is one GPU. */
export const DRI_DIR = '/dev/dri';
/**
 * What the probe runs in the container to show it sees the GPU. For AMD it
 * opens the devices for reading and writing, as ROCm does, instead of only
 * finding them: a device a container lists but can't open is the usual
 * failure.
 */
export const GPU_PROBE_COMMAND = Object.freeze({
  nvidia: Object.freeze(['nvidia-smi', '-L']),
  amd: Object.freeze([
    'sh',
    '-c',
    'for d in /dev/kfd /dev/dri/renderD*; do test -r "$d" -a -w "$d" || ' +
      '{ echo "cannot open $d" >&2; exit 1; }; done; echo "/dev/kfd and the render nodes open"',
  ]),
});

export const LIVE_USAGE_FILE = 'usage.json';
export const LIVE_USAGE_MS = 10_000;
/** How long a Git jail that did not work is left alone by jobs that ended. */
export const JAIL_RETRY_MS = 5000;
/** How often the end of a job is tried again after Git works again. */
export const END_TRIES = 3;
/** The longest report of live usage that is read: a short entry per model. */
export const LIVE_USAGE_MAX_BYTES = 256 * 1024;

/** Where a clone keeps the branches of its host. */
export const TRACKING = 'refs/remotes/origin/';

export const TRACKED = TRACKING.slice(0, -1);
export const TRACKED_HEAD = `${TRACKING}HEAD`;
export const TAGS = 'refs/tags/';

/** The commit of the host's `HEAD`, in the daemon's own repository. */
export const HOST_HEAD = 'refs/host/HEAD';

/**
 * What to fetch. As a pattern, `HEAD` may be missing: that of a bare repository
 * can name a branch nobody has pushed.
 */
export const REFSPECS = [`+refs/heads/*:${TRACKING}*`, `+HEAD*:${HOST_HEAD}*`];

/** A name Git takes for a ref, and that was UTF-8. */
export const NO_REF =
  /(?:^|\/)\.|\.\.|\.lock$|[\0- ~^:?*[\\\u007F\uFFFD]|@\{|\.$/;

/** No path is longer, so git cannot keep a ref of such a name in a file. */
export const MAX_REF_NAME = 4096;

/** A larger file in conflict always needs somebody. */
export const MAX_CONFLICT_BYTES = 2000000;
/** Conflict sides may come from either Windows or Unix worktrees. */
export const CONFLICT_NEWLINE = /\r?\n/;

/** There while the wrapper waits for its turn to run checks, which holds the
 * job's deadline. */
export const CHECK_WAIT_FILE = 'check-wait.json';

/** The longest all such waits of one job take, and with them what its deadline
 * moves: any job of the agent user can write that file. */
export const CHECK_WAIT_MAX_MS = 20 * MINUTE_MS;
