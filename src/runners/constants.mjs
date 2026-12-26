import { DAY_MS, MINUTE_MS } from '#core/constants.mjs';

/** Where `vespiary install runners` puts the slot users' files by default. */
export const DEFAULT_RUNNERS_ROOT = '/var/lib/vespiary-runners';

/** The orchestrator's health port; slot n listens on this plus n. */
export const DEFAULT_HEALTH_PORT = 18_080;

/** The daemon's API port when the install is not told another. */
export const DEFAULT_DAEMON_PORT = 7700;

/** The most slots one node may install. */
export const MAX_SLOTS = 64;

/** The user the vendor orchestrator runs as; it alone reads the secret. */
export const ORCHESTRATOR_USER = 'vespiary-runner-orch';

/** Slot users are this prefix plus the slot number. */
export const SLOT_USER_PREFIX = 'vespiary-runner-';

/** The first uid of the slot users; the orchestrator user takes the one before. */
export const DEFAULT_FIRST_UID = 61_001;

/** Subordinate ids each slot user gets for rootless Docker. */
export const SUBID_COUNT = 65_536;
export const SUBID_START = 300_000_000;

export const ORCHESTRATOR_UNIT = 'vespiary-runner-orchestrator';
export const SLOT_UNIT = 'vespiary-runner';
export const RUNNERS_SLICE = 'vespiary-runners.slice';

/** systemd unit states in which the process exists or is about to. */
export const ALIVE_UNIT_STATES = new Set([
  'active',
  'activating',
  'deactivating',
  'reloading',
]);

/** A unit systemd does not know, or that never ran. */
export const INACTIVE_UNIT = Object.freeze({
  activeState: 'inactive',
  subState: 'dead',
  mainPid: 0,
  result: 'success',
});

/** Pool and slot desired states. */
export const DESIRED_STATES = /** @type {const} */ ([
  'running',
  'drained',
  'stopped',
]);

/** The actions an admin can take on a pool or a slot. */
export const RUNNER_ACTIONS = /** @type {const} */ ([
  'start',
  'stop',
  'restart',
  'drain',
]);

/**
 * Slot states that hold a session or job, or are about to: what a stop
 * ends.
 */
export const LIVE_SLOT_STATES = /** @type {const} */ ([
  'busy',
  'starting',
  'stopping',
]);

/**
 * A flag the units pass to a vendor binary, such as a pool's label: a plain
 * word, as `runner-run` splits the daemon's flags on whitespace and refuses
 * anything a shell or systemd would read.
 */
export const PLAIN_WORD = /^[\w./:@%+=,-]+$/;

/** Token scopes of runner sessions: `runner:<pool id>/<slot>`. */
export const RUNNER_SCOPE_PREFIX = 'runner:';

/** How long `systemctl` may take before a call counts as failed. */
export const SYSTEMCTL_TIMEOUT_MS = 15_000;

/** How long a health probe waits for an answer. */
export const PROBE_TIMEOUT_MS = 2000;

/** Runner messages older than this are deleted. */
export const MESSAGE_RETENTION_MS = 7 * DAY_MS;

/** Messages one runner_inbox call returns at most. */
export const INBOX_LIMIT = 100;

/** The longest message a runner session may send another. */
export const MAX_MESSAGE_CHARS = 8000;

/** Lines `runners logs` returns without `--lines`. */
export const DEFAULT_LOG_LINES = 200;

/** Where the leader keeps which runner alerts are raised. */
export const KV_NAMESPACE = 'runners';
export const KV_ALERTS_KEY = 'alerts';

/** How long the orchestrator may take to answer /healthz after a start. */
export const STARTUP_GRACE_MS = 3 * MINUTE_MS;

/** System units shared by all runner installations. */
export const SYSTEMD_DIR = '/etc/systemd/system';
/** Claude and GitHub share the same installation record. */
export const MANIFEST = '/etc/vespiary/runners.json';
/** Shell for accounts restricted to running services. */
export const NOLOGIN = '/usr/sbin/nologin';
/** Public origin for runner documentation, releases and job links. */
export const GITHUB_WEB = 'https://github.com';
