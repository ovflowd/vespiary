import { UNIT_METADATA_DENY } from '#core/constants.mjs';

/** @import { Check, StyleFormat } from './types.d.ts' */

/**
 * Read-modify-write attempts of a settings section before a version conflict is
 * reported.
 */
export const CONFLICT_RETRIES = 3;

/**
 * Hosts where a plain-http `--url` does not expose the API token to the
 * network.
 */
export const LOOPBACK_URL_HOSTS = new Set([
  'localhost',
  '127.0.0.1',
  '[::1]',
  '::1',
]);

/** Listen hosts that `init` turns into a `localhost` dashboard URL. */
export const LOCAL_LISTEN_HOSTS = new Set([
  '127.0.0.1',
  '::1',
  'localhost',
  '0.0.0.0',
  '::',
]);

/** Listen hosts that only accept connections from this machine. */
export const LOOPBACK_LISTEN_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);

export const DEFAULT_LISTEN = Object.freeze({ host: '127.0.0.1', port: 7700 });

/** How long `<binary> --version` may take. */
export const VERSION_TIMEOUT_MS = 15_000;

/** How long one agent CLI install may take. */
export const INSTALL_TIMEOUT_MS = 10 * 60_000;

/** How long pulling one local model may take: they run to tens of GB. */
export const MODEL_PULL_TIMEOUT_MS = 3 * 60 * 60_000;

/** How long `uv tool dir --bin` or `pipx environment` may take to answer. */
export const TOOL_QUERY_TIMEOUT_MS = 15_000;

export const GIB = 1024 ** 3;

/** Free disk below which `doctor` warns, in GiB (below one GiB it fails). */
export const LOW_DISK_GIB = 5;

/** How long `init` waits for a freshly started service to answer. */
export const DAEMON_START_WAIT_MS = 15_000;

export const DAEMON_POLL_MS = 500;

/** How long `nodes add --ssh` waits for the new node to join. */
export const NODE_ONLINE_WAIT_MS = 90_000;

/** Timeout of one `/healthz` probe. */
export const HEALTH_TIMEOUT_MS = 2000;

/** How often `messaging pair` asks for a new QR code or the connected state. */
export const PAIR_POLL_MS = 2000;

export const DEFAULT_PAIR_TIMEOUT_SEC = 300;

/** Seconds per unit of a duration argument such as `15m`. */
export const DURATION_UNITS_SEC = Object.freeze({
  s: 1,
  m: 60,
  h: 3600,
  d: 86_400,
  w: 604_800,
});

/** Words `parseBoolean` accepts for true and for false. */
export const TRUE_WORDS = new Set([
  'true',
  'yes',
  'on',
  '1',
  'enable',
  'enabled',
]);
export const FALSE_WORDS = new Set([
  'false',
  'no',
  'off',
  '0',
  'disable',
  'disabled',
]);

export const SERVICE_KINDS = /** @type {const} */ ([
  'none',
  'systemd-user',
  'systemd-system',
]);

export const SHELLS = /** @type {const} */ (['bash', 'zsh', 'fish']);

export const JOB_MOVES = /** @type {const} */ (['up', 'down', 'top', 'bottom']);

export const APPROVAL_STATES = /** @type {const} */ ([
  'pending',
  'approved',
  'denied',
  'expired',
  'cancelled',
]);

/**
 * Which secrets each platform's channel needs, and the flags that provide them.
 */
export const PLATFORM_SECRETS = /** @type {const} */ ({
  whatsapp: [],
  telegram: [
    {
      key: 'botToken',
      flag: '--bot-token',
      label: 'Telegram bot token (from @BotFather)',
    },
  ],
  discord: [
    { key: 'botToken', flag: '--bot-token', label: 'Discord bot token' },
  ],
  slack: [
    {
      key: 'botToken',
      flag: '--bot-token',
      label: 'Slack bot token (xoxb-...)',
    },
    {
      key: 'appToken',
      flag: '--app-token',
      label: 'Slack app-level token for Socket Mode (xapp-...)',
    },
  ],
});

/** Account credential kinds `init --account provider:<kind>=...` accepts. */
export const ACCOUNT_KINDS = Object.freeze(
  /** @type {Record<string, 'api_key' | 'oauth_token' | 'cli_login'>} */ ({
    '': 'api_key',
    key: 'api_key',
    'api-key': 'api_key',
    oauth: 'oauth_token',
    'oauth-token': 'oauth_token',
    login: 'cli_login',
  })
);

/** Project fields `projects set` changes, by every name it accepts for them. */
export const PROJECT_KEYS = Object.freeze(
  /** @type {Record<string, string>} */ ({
    source: 'source',
    branch: 'defaultBranch',
    defaultBranch: 'defaultBranch',
    setup: 'setupCommand',
    setupCommand: 'setupCommand',
    reviewInstall: 'reviewInstall',
    push: 'pushBranches',
    pushBranches: 'pushBranches',
    jobBranchPatterns: 'jobBranchPatterns',
    labels: 'labels',
    providerOverrides: 'providerOverrides',
    sync: 'sync',
    maxAge: 'sync.maxAgeMin',
    'sync.maxAgeMin': 'sync.maxAgeMin',
    exclude: 'sync.exclude',
    'sync.exclude': 'sync.exclude',
    'sync.maxBytes': 'sync.maxBytes',
    'sync.maxFiles': 'sync.maxFiles',
    'sync.timeoutSec': 'sync.timeoutSec',
  })
);

/** Pattern of a store URL `init` accepts besides `sqlite`. */
export const POSTGRES_URL = /^(postgres(ql)?:\/\/|env:|file:)/;

/** Where Debian, Ubuntu and Arch keep the socket of PostgreSQL. */
export const LOCAL_SOCKET_DIR = '/var/run/postgresql';

/** The database of Vespiary on the PostgreSQL of this machine. */
export const LOCAL_DATABASE = 'vespiary';

export const LOCAL_DATABASE_WAIT_MS = 5000;

export const OS_RELEASE = '/etc/os-release';

/** The oldest PostgreSQL the migrations have run on. */
export const MIN_POSTGRES_MAJOR = 14;

/** How long one step of setting PostgreSQL up may take, packages included. */
export const POSTGRES_STEP_MS = 15 * 60 * 1000;

/** Where Arch's package keeps the server's data. */
export const ARCH_POSTGRES_DATA = '/var/lib/postgres/data';

export const UNIT_NAME = 'vespiary.service';

/** Holds the daemon's TCP address while it restarts (socket activation). */
export const SOCKET_UNIT = 'vespiary.socket';

export const SYSTEM_UNIT_DIR = '/etc/systemd/system';

/** Where cron and `at` keep the lists of users they refuse. */
export const ETC_DIR = '/etc';

/** The user deploy/systemd/vespiary-agent@.service runs jobs as. */
export const AGENT_USER = 'vespiary-agent';

/** The socket that starts a job as the agent user. */
export const AGENT_SOCKET_UNIT = 'vespiary-agent.socket';

export const AGENT_SERVICE_UNIT = 'vespiary-agent@.service';

/** The user deploy/systemd/vespiary-review@.service is to run reviews as. */
export const REVIEW_USER = 'vespiary-review';

export const REVIEW_SOCKET_UNIT = 'vespiary-review.socket';

export const REVIEW_SERVICE_UNIT = 'vespiary-review@.service';

export const UNIT_DOCS =
  'https://github.com/ovflowd/vespiary/blob/main/docs/deployment/bare-metal.md';

export const AGENT_UNIT_DOCS =
  'https://github.com/ovflowd/vespiary/blob/main/docs/security.md#agent-user';

export const REVIEW_UNIT_DOCS =
  'https://github.com/ovflowd/vespiary/blob/main/docs/security.md#review-user';

/**
 * What under VESPIARY_HOME a job never needs: the agent unit hides them even
 * where one was created group-readable. Two lists, as
 * deploy/systemd/vespiary-agent@.service writes them: the key and the store,
 * then the rest.
 */
export const AGENT_HIDDEN = Object.freeze([
  [
    'master.key',
    'backup.key',
    'vespiary.db',
    'vespiary.db-wal',
    'vespiary.db-shm',
    'vespiary.db-journal',
    // The new database of a restore, a move or an undo, while one is made.
    'vespiary.db.restoring',
    'vespiary.db.moving',
    'vespiary.db.undoing',
    // What the last move was, with the address of the other database.
    'store-move.json',
  ],
  [
    'config.yaml',
    'backups',
    'restore-pending.json',
    'run',
    'executor',
    'files',
    'logs',
    'orchestrator',
    'accounts',
  ],
]);

/**
 * The daemon user's own dotfiles: its CLIs' logins and config, git's and the
 * shell's. Under a umask of 0007 they are created group-writable, and the
 * daemon runs what they configure.
 */
export const AGENT_HIDDEN_DOTFILES = Object.freeze([
  '.claude',
  '.claude.json',
  '.codex',
  '.grok',
  '.copilot',
  '.config',
  '.gitconfig',
  '.git-credentials',
  '.ssh',
  '.gnupg',
  '.npmrc',
  '.bashrc',
  '.profile',
]);

/**
 * Where the agent CLIs are installed: agents run them, and so does the daemon,
 * as itself.
 */
export const AGENT_READ_ONLY = Object.freeze(['.local', '.opencode']);

/**
 * All that the review unit shows of the data directory: where the agent CLIs
 * are, and in `bin` Vespiary's own signing and hook programs.
 */
export const REVIEW_SHOWN = Object.freeze(['.local', '.opencode', 'bin']);

/**
 * What jobs write in the data directory, opened again where it is in one of
 * the read-only folders, as ~/.local/share/vespiary is.
 */
export const AGENT_WRITABLE = Object.freeze(['jobs', 'worktrees', 'repos']);

/**
 * The usual bin directories, after Node's own and the user's, since systemd
 * starts services with a minimal PATH.
 */
export const SYSTEM_BIN_DIRS = Object.freeze([
  '/usr/local/sbin',
  '/usr/local/bin',
  '/usr/sbin',
  '/usr/bin',
  '/sbin',
  '/bin',
]);

const SANDBOX = Object.freeze([
  'NoNewPrivileges=yes',
  'ProtectSystem=full',
  'ProtectKernelTunables=yes',
  'ProtectKernelModules=yes',
  UNIT_METADATA_DENY,
  'ProtectControlGroups=yes',
  'ProtectClock=yes',
  'RestrictRealtime=yes',
  'LockPersonality=yes',
]);

/**
 * The agent unit's sandbox: the daemon's, without `RestrictSUIDSGID=yes`
 * either. Its seccomp filter makes bubblewrap 0.13's mount calls fail with
 * ENOSYS ("Can't open source /: Function not implemented"), and Codex and
 * Claude Code sandbox their commands with bubblewrap. `NoNewPrivileges=yes`
 * already keeps a setuid file from granting anything.
 */
export const AGENT_SANDBOX = SANDBOX;

/**
 * Sandboxing for the system unit, which deploy/systemd/vespiary.service
 * repeats. The user unit gets none: a user manager cannot apply most of it.
 */
export const SYSTEM_HARDENING = Object.freeze([
  'LimitNOFILE=65536',
  // Git on the work of jobs counts here. If the kernel ends one for lack of memory, systemd
  // leaves the daemon running.
  'OOMPolicy=continue',
  '',
  ...SANDBOX,
]);

/** How long root's installers and `updates` wait for a daemon's answer. */
export const ROOT_REQUEST_TIMEOUT_MS = 2 * 60_000;

/** Where systemd keeps the users whose services outlive their sessions. */
export const LINGER_DIR = '/var/lib/systemd/linger';

export const JUST_NOW_MS = 45_000;

/** The exit code of a command cancelled with Ctrl-C. */
export const CANCELLED_EXIT_CODE = 130;

export const STATUS_LABEL_WIDTH = 16;

/**
 * The colour and mark a check's status prints with.
 *
 * @type {Readonly<Record<Check['status'], [StyleFormat, string]>>}
 */
export const CHECK_MARKS = Object.freeze({
  ok: ['green', '✓'],
  warn: ['yellow', '!'],
  fail: ['red', '✗'],
  info: ['cyan', 'i'],
  skip: ['dim', '-'],
});

/** `vespiary backup` writes an owner-only file: it holds every secret, encrypted. */
export const BACKUP_FILE_MODE = 0o600;

export const NODE_ERROR_EXCERPT = 200;

export const DEFAULT_AUDIT_TAIL = 50;
export const MAX_AUDIT_TAIL = 5000;

export const DEFAULT_PANE_LINES = 80;
export const MAX_PANE_LINES = 10_000;

export const MAX_TIMEOUT_MIN = 10_080;

export const QUEUE_TITLE_LENGTH = 120;

export const DEFAULT_LIMIT = 50;

export const DEFAULT_RECENT_EVENTS = 20;

export const MAX_PORT = 65_535;

export const DEFAULT_LOG_TAIL = 200;

/** NVIDIA's container toolkit repositories (docs.nvidia.com, December 2026). */
export const NVIDIA_TOOLKIT = Object.freeze({
  docs: 'https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/install-guide.html',
  gpgKey: 'https://nvidia.github.io/libnvidia-container/gpgkey',
  // apt reads an ASCII-armored key from a .asc file, so no gpg --dearmor pipe.
  keyring: '/usr/share/keyrings/nvidia-container-toolkit-keyring.asc',
  aptList: '/etc/apt/sources.list.d/nvidia-container-toolkit.list',
  // apt expands $(ARCH) itself.
  aptSource:
    'https://nvidia.github.io/libnvidia-container/stable/deb/$(ARCH) /',
  rpmRepo:
    'https://nvidia.github.io/libnvidia-container/stable/rpm/nvidia-container-toolkit.repo',
  yumRepo: '/etc/yum.repos.d/nvidia-container-toolkit.repo',
  // zypper reads .repo files from here too; writing the file, unlike
  // `zypper addrepo`, doesn't fail when the repository is already there.
  zyppRepo: '/etc/zypp/repos.d/nvidia-container-toolkit.repo',
  // Where nvidia-ctk keeps the runtime's settings, no-cgroups among them.
  ctkConfig: '/etc/nvidia-container-runtime/config.toml',
  // Where `nvidia-ctk runtime configure` registers the runtime for rootful
  // Docker; rootless Docker's is under the user's home.
  daemonJson: '/etc/docker/daemon.json',
  package: 'nvidia-container-toolkit',
});

/** Where ROCm's install guide and Docker's are. */
export const ROCM_DOCS =
  'https://rocm.docs.amd.com/projects/install-on-linux/en/latest/';
export const DOCKER_INSTALL_DOCS = 'https://docs.docker.com/engine/install/';

/** How long one GPU detection command may take. */
export const GPU_DETECT_TIMEOUT_MS = 15_000;

/** The distro families `vespiary install gpu` knows packages for. */
export const DISTRO_FAMILIES = /** @type {const} */ ([
  'debian',
  'rhel',
  'suse',
  'arch',
]);
/** How often `accounts login` asks the daemon how a sign-in is going. */
export const LOGIN_POLL_MS = 1000;

/**
 * When removing a provider account or a chat channel keeps its credential. A
 * key entered later for an account from before 0.3.0-rc.5 stays too.
 */
export const KEPT_SECRET =
  '(kept if added with vespiary secrets add, or connected before 0.3.0-rc.5)';
