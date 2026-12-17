import { MINUTE_MS, SECOND_MS } from '#core/constants.mjs';

/** Where `vespiary install runners --kind codex` puts its files by default. */
export const DEFAULT_CODEX_ROOT = '/var/lib/vespiary-codex';

/** The root-owned record of the Codex install, apart from Claude's. */
export const DEFAULT_CODEX_MANIFEST = '/etc/vespiary/runners-codex.json';

/** Instance users are this prefix plus the instance number. */
export const CODEX_USER_PREFIX = 'vespiary-codex-';

/** The first uid of the instance users, clear of the Claude slots' range. */
export const DEFAULT_CODEX_FIRST_UID = 62_001;

/** The server of one instance: one CODEX_HOME, one ChatGPT login. */
export const CODEX_UNIT = 'vespiary-codex';

/** A oneshot that asks the running server for a manual pairing code. */
export const CODEX_PAIR_UNIT = 'vespiary-codex-pair';

/** `codex login --device-auth` as the instance user, into its CODEX_HOME. */
export const CODEX_LOGIN_UNIT = 'vespiary-codex-login';

/**
 * A oneshot that signs an instance out and empties its CODEX_HOME and work
 * directory, once no pool uses it any more.
 */
export const CODEX_RESET_UNIT = 'vespiary-codex-reset';

/**
 * The file in an instance's config directory naming the pool whose login
 * its CODEX_HOME holds. Another pool gets the instance only after a reset.
 */
export const OWNER_FILE = 'owner';

/** The oldest Codex whose `remote-control` has `pair --json` and the flags. */
export const CODEX_MIN_VERSION = '0.177.4';

/** How the server's log marks each start, so old status lines never count. */
export const START_MARKER = '--- vespiary-codex start ---';

/**
 * How long `systemctl start` waits for the pairing oneshot: longer than its
 * TimeoutStartSec=90, so systemd, not the client, ends one that hangs.
 * Codex's own request waits 30 s.
 */
export const PAIR_TIMEOUT_MS = 100 * SECOND_MS;

/** How long a sign-in waits for Codex to print its link and code. */
export const LOGIN_SHOW_TIMEOUT_MS = 20 * SECOND_MS;

/** How often the sign-in's output is read while it starts. */
export const LOGIN_POLL_MS = 250;

/** Codex's device codes expire after 15 minutes. */
export const LOGIN_CODE_TTL_MS = 15 * MINUTE_MS;

/** The variable the server reads its Vespiary MCP token from. */
export const MCP_TOKEN_ENV = 'VESPIARY_MCP_TOKEN';

/** systemd unit states in which the process exists or is about to. */
export const ALIVE = new Set([
  'active',
  'activating',
  'deactivating',
  'reloading',
]);
