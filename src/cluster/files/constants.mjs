/**
 * What a shared folder allows: `read` (list, stat, fetch with approval),
 * `outbox` (files the human drops for Vespiary, fetched without asking) and
 * `inbox` (create-only drops from Vespiary).
 */
export const FILE_MODES = /** @type {const} */ (['read', 'outbox', 'inbox']);

/** The modes files can be read from. */
export const READABLE_MODES = new Set(['read', 'outbox']);

/**
 * Paths a node never serves, whatever its config says. A pattern without a
 * slash matches any one path segment; with slashes it matches consecutive
 * segments. `*` and `?` stay within a segment.
 */
export const DEFAULT_DENY = Object.freeze([
  '.ssh',
  '.gnupg',
  '.aws',
  '.azure',
  '.kube',
  '.docker',
  '.password-store',
  '.netrc',
  '.npmrc',
  '.pypirc',
  '.git-credentials',
  '.env',
  '.env.*',
  'id_*',
  '*.pem',
  '*.key',
  '*.p12',
  '*.pfx',
  '*.kdbx',
  '*.keychain',
  '*.keychain-db',
  '.config/op',
  '.config/gcloud',
  '.config/google-chrome',
  '.config/chromium',
  '.mozilla',
  'Library/Keychains',
  'Library/Cookies',
  'Library/Application Support/Google/Chrome',
  'Library/Application Support/Firefox',
  'Library/Group Containers/2BUA8C4S2C.com.1password',
  'AppData/Local/Google/Chrome',
  'AppData/Roaming/Mozilla',
  'AppData/Roaming/Microsoft/Protect',
  'AppData/Roaming/Microsoft/Credentials',
  'AppData/Local/Microsoft/Credentials',
  '1Password',
  'Bitwarden',
  'KeePassXC',
]);

/**
 * Extensions a drop may never have: anything a double click runs or that
 * changes how the system behaves.
 */
export const BLOCKED_EXTENSIONS = new Set([
  '.exe',
  '.msi',
  '.msix',
  '.appx',
  '.bat',
  '.cmd',
  '.com',
  '.ps1',
  '.psm1',
  '.vbs',
  '.vbe',
  '.js',
  '.jse',
  '.wsf',
  '.wsh',
  '.hta',
  '.cpl',
  '.lnk',
  '.url',
  '.scr',
  '.reg',
  '.jar',
  '.app',
  '.command',
  '.tool',
  '.pkg',
  '.dmg',
  '.desktop',
  '.sh',
  '.scpt',
  '.workflow',
  '.terminal',
  '.inetloc',
]);

/** Windows device names, reserved in any folder and with any extension. */
export const WINDOWS_RESERVED =
  /^(con|conin\$|conout\$|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]) *(\..*)?$/i;

/** The bytes one `files.read` or `files.write` call carries. */
export const FILE_CHUNK_BYTES = 1024 * 1024;

/** Entries one `files.ls` call returns at most. */
export const MAX_LS_ENTRIES = 500;

/** How deep one `files.ls` call walks. */
export const MAX_LS_DEPTH = 3;

/** The longest relative path an op may name. */
export const MAX_FILE_PATH = 1024;

/** The longest file name a drop may have. */
export const MAX_FILE_NAME = 200;

/** Defaults of the node's `files` limits. */
export const FILE_LIMITS = Object.freeze({
  maxFileBytes: 25 * 1024 * 1024,
  maxBytesPerDay: 200 * 1024 * 1024,
  inboxQuotaBytes: 1024 * 1024 * 1024,
});

/** The hard ceiling of a file's size, whatever a config says. */
export const MAX_FILE_BYTES = 1024 * 1024 * 1024;

/** Drops a clash renames to `name (n).ext` at most. */
export const MAX_NAME_CLASHES = 50;

/** How long a node remembers a finished drop, so a resent commit is a no-op. */
export const COMMIT_MEMORY_MS = 60 * 60 * 1000;

/** Staged parts of drops older than this are removed. */
export const STALE_PART_MS = 24 * 60 * 60 * 1000;

/**
 * What the node asks its own person to confirm before it acts, when its
 * config says nothing: every drop, and no fetch.
 */
export const CONFIRM_DEFAULTS = Object.freeze({ drops: true, fetches: false });

/**
 * The most fetches a node keeps waiting for its person at once: past it,
 * the oldest waiting one goes, so a primary asking for file after file
 * cannot grow the daemon's memory without bound.
 */
export const MAX_FETCH_HOLDS = 500;

/** How long a held drop or fetch waits for the person on the node. */
export const HOLD_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * How long a fetch the person on the node allowed stays allowed, while the
 * file is unchanged: the longest an approval on the primary waits
 * (`approvals.timeoutSec`, a day at most), and an hour more.
 */
export const ALLOWED_FETCH_MS = 25 * 60 * 60 * 1000;

/** The quarantine command on macOS, and how long it may take. */
export const XATTR_COMMAND = '/usr/bin/xattr';
export const XATTR_TIMEOUT_MS = 5_000;

/** How long the primary keeps a drop for a node that is asleep. */
export const QUEUE_MS = 7 * 24 * 60 * 60 * 1000;

/** How often the primary looks for queued drops whose node is back. */
export const DELIVER_EVERY_MS = 30_000;

/** Where the primary keeps the drops that wait for their node, in its kv. */
export const FILES_QUEUE_NS = 'node-files-queue';

/** Where the primary keeps each node's narrowing of what it shares. */
export const FILES_POLICY_NS = 'node-files';
