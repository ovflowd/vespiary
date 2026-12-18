import { DAY_MS, MINUTE_MS, SECOND_MS } from '#core/constants.mjs';

/** The REST API every scope is reached through. */
export const GITHUB_API = 'https://api.github.com';

/** The `X-GitHub-Api-Version` Vespiary was written against. */
export const GITHUB_API_VERSION = '2022-11-28';

/** How long one GitHub API call may take. */
export const API_TIMEOUT_MS = 20 * SECOND_MS;

/** How long the runner download may take. */
export const DOWNLOAD_TIMEOUT_MS = 10 * MINUTE_MS;

/** The largest runner archive accepted. */
export const MAX_DOWNLOAD_BYTES = 512 * 1024 * 1024;

/** Hosts a runner archive may be downloaded from, redirects included. */
export const DOWNLOAD_HOSTS = Object.freeze([
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
]);

/** Slot users are this prefix plus the slot number. */
export const CI_USER_PREFIX = 'vespiary-ci-';

/** The group of every CI slot user, so slots can read the runner cache. */
export const CI_GROUP = 'vespiary-ci';

/**
 * The group of CI slot users with rootless Docker: its user unit starts only
 * for them, apart from the Claude slots' group.
 */
export const CI_DOCKER_GROUP = 'vespiary-ci-docker';

/** The rootless Docker user unit of CI slots. */
export const CI_DOCKERD_USER_UNIT = 'vespiary-ci-dockerd.service';

/** The first uid of the CI slot users, apart from the Claude slots'. */
export const CI_FIRST_UID = 62_001;

/** Subordinate ids of CI slots start after every Claude slot's range. */
export const CI_SUBID_START = 400_000_000;

/** The systemd template of one CI slot. */
export const CI_UNIT = 'vespiary-ci';

/** Registrations Vespiary creates are named `vsp-<node>-<slot>-<random>`. */
export const NAME_PREFIX = 'vsp';

/** Labels every Vespiary runner carries, besides the pool's own. */
export const BASE_LABELS = Object.freeze(['self-hosted', 'linux', 'vespiary']);

/** How often the scope's visibility and group settings are checked again. */
export const VISIBILITY_TTL_MS = 5 * MINUTE_MS;

/** How often the runner list is read from GitHub, at most. */
export const LIST_INTERVAL_MS = 30 * SECOND_MS;

/** How often the runner release and its end-of-life dates are read. */
export const RELEASE_INTERVAL_MS = 6 * 60 * MINUTE_MS;

/** A runner that exits sooner than this after start backs off. */
export const FAST_EXIT_MS = 60 * SECOND_MS;

/** The longest back-off of a slot or a pool. */
export const MAX_BACKOFF_MS = 15 * MINUTE_MS;

/** The shortest wait after a rate limit without a hint. */
export const MIN_RATE_LIMIT_MS = MINUTE_MS;

/** How long after a DELETE a runner must show no job before its stop. */
export const DRAIN_GRACE_MS = 15 * SECOND_MS;

/** An idle runner GitHub reports offline this long raises an alert. */
export const OFFLINE_ALERT_MS = 2 * MINUTE_MS;

/** Version end-of-life dates within this raise an alert. */
export const VERSION_WARN_MS = 14 * DAY_MS;

/** Jobs kept in a pool's history. */
export const JOB_HISTORY = 50;

/** The largest job hook file read. */
export const MAX_EVENT_BYTES = 4096;

/** Hook files read per slot and tick, at most. */
export const MAX_EVENTS_PER_TICK = 20;

/** Where the leader keeps each pool's job history. */
export const KV_JOBS_PREFIX = 'github-jobs:';

/**
 * Runner exit codes (`Constants.cs` of actions/runner): what each means for
 * the slot.
 */
export const EXIT = Object.freeze({
  success: 0,
  terminated: 1,
  retryable: 2,
  updating: 3,
  runOnceUpdating: 4,
  sessionConflict: 5,
  configurationRefreshed: 6,
  versionDeprecated: 7,
});

/**
 * How long the primary waits for a satellite to start a slot: `systemctl
 * start --no-block` returns at once, but the node writes the start and sets
 * the limits first, and a call waits for a dropped tunnel to come back.
 */
export const CI_START_TIMEOUT_MS = 60_000;

/** Slot starts a satellite remembers, so a resent one is not run twice. */
export const CI_STARTS_KEPT = 64;
