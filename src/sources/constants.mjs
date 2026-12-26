import {
  MAX_COMMAND_OUTPUT_BYTES,
  MINUTE_MS,
  SECOND_MS,
} from '#core/constants.mjs';

/** File remote kinds: where a file project's files live. */
export const FILE_REMOTE_KINDS = Object.freeze(['sftp', 'scp', 'smb']);

/** The kinds reached over SSH, which pin a host key. */
export const SSH_KINDS = Object.freeze(['sftp', 'scp']);

/** The alert raised when a remote's SSH host key no longer matches its pin. */
export const HOST_KEY_ALERT = 'integration.host_key_changed';

/** Samba transport protection: SMB3 encryption, or signing only. */
export const SMB_PROTECTIONS = Object.freeze(['encrypt', 'sign']);

/** The branch of a file project's local repository that holds snapshots. */
export const SOURCE_BRANCH = 'vespiary/source';

/**
 * How the daemon's own folder for the index of a pull starts, in the Git
 * folder of a snapshot repository. It is never opened to the group.
 */
export const SNAPSHOT_INDEX_PREFIX = 'vespiary-index-';

/** States of a write back: waiting for approval, then one outcome. */
export const WRITE_STATES = Object.freeze([
  'pending',
  'applying',
  'applied',
  'conflict',
  'failed',
  'denied',
]);

/** Sync defaults per file project, each overridable in its `sync` field. */
export const SYNC_DEFAULTS = Object.freeze({
  maxAgeMin: 5,
  maxBytes: 1024 * 1024 * 1024,
  maxFiles: 100_000,
  timeoutSec: 600,
  exclude: /** @type {string[]} */ ([]),
});

/** How often a running pull's output is measured against its limits. */
export const PULL_WATCH_MS = 500;

/**
 * The most a tar stream adds per file over its bytes: a 512-byte header and
 * up to 511 bytes of padding.
 */
export const TAR_ENTRY_OVERHEAD = 1024;

/** How long one listing, test or key scan may take. */
export const PROBE_TIMEOUT_MS = 30 * SECOND_MS;

/** ssh's own connect timeout, in seconds, kept below PROBE_TIMEOUT_MS. */
export const SSH_CONNECT_TIMEOUT_SEC = 15;

/** Entries a folder listing returns at most. */
export const MAX_LIST_ENTRIES = 2000;

/** Changed files one write back lists in its approval's summary. */
export const SUMMARY_FILES = 20;

/** How often each node looks for approved writes it has not applied yet. */
export const WRITE_SWEEP_MS = MINUTE_MS;

/** How long a write may sit in `applying` before a sweep retries it. */
export const APPLYING_STALE_MS = 30 * MINUTE_MS;

/**
 * The store lease a node holds on a project's writes while it applies one,
 * so the nodes of a cluster apply them one at a time. Renewed every third of
 * it; a node that dies holding it blocks the others this long.
 */
export const WRITE_LEASE_MS = 5 * MINUTE_MS;

/** The prefix of that lease's name, before the project id. */
export const WRITE_LEASE_PREFIX = 'source-write:';

/** The repository listing is cached this long per Git account. */
export const REPO_CACHE_MS = 10 * MINUTE_MS;

/** Repositories one listing reads at most, over every page. */
export const MAX_REPOS = 2000;

/** Each installation costs a token mint and its own listing. */
export const MAX_INSTALLATIONS = 200;

/** One page of a host's repository or branch API. */
export const PAGE_SIZE = 100;

/** Branches one listing reads at most. */
export const MAX_BRANCHES = 500;

/** Timeout of one call to a Git host's API. */
export const HOST_API_TIMEOUT_MS = 15 * SECOND_MS;

/** Timeout of `git ls-remote` against a generic host. */
export const LS_REMOTE_TIMEOUT_MS = 30 * SECOND_MS;

/** Committer of snapshot commits, which no person made. */
export const SNAPSHOT_AUTHOR = Object.freeze({
  name: 'Vespiary',
  email: 'vespiary@localhost',
});

/**
 * Written to the snapshot repository's `info/attributes`, which wins over any
 * `.gitattributes` the remote holds: blobs stay the remote's exact bytes, so
 * a blob id can be compared with a hash of the remote file.
 */
export const RAW_ATTRIBUTES =
  '* -text -filter -ident -diff -merge -export-ignore -export-subst -working-tree-encoding\n';

/** Timeout of one git call on a snapshot repository. */
export const SOURCE_GIT_TIMEOUT_MS = 5 * MINUTE_MS;

/** The largest file a write back reads out of git at once. */
export const MAX_BLOB_BYTES = 512 * 1024 * 1024;

/** Files `git hash-object` hashes per call. */
export const HASH_BATCH = 200;

/** Paths one `ls -ld` checks per call, to stay within the remote's ARG_MAX. */
export const INSPECT_BATCH = 200;

/** The longest patch of one file a write's diff returns, cut beyond it. */
export const MAX_PATCH_BYTES = 512 * 1024;

/**
 * Both versions of a file together above this are not compared at all. A
 * patch can be twice its input, a sign on every line, and git's output must
 * fit in `MAX_COMMAND_OUTPUT_BYTES`.
 */
export const MAX_DIFF_INPUT_BYTES = MAX_COMMAND_OUTPUT_BYTES / 4;

/** How many writes' file lists are kept in memory. */
export const DIFF_CACHE_WRITES = 50;

/** Leave space for counts of withheld deletes and undisplayed changes. */
export const SUMMARY_RESERVE_CHARS = 160;

// type and perms, links (`?` from sftp), owner, group, size, three date
// fields, then the name, which may hold spaces; sftp prints it as the full
// path.
export const LONG_LINE =
  /^([dlbcps-])([rwxsStT-]{9})[.+@]?\s+\S+\s+\S+\s+\S+\s+(\d+)\s+\S+\s+\S+\s+\S+\s(.+)$/u;

export const PERMISSION_BITS = [
  0o400, 0o200, 0o100, 0o040, 0o020, 0o010, 0o004, 0o002, 0o001,
];

// "  name   D   0  Thu Dec 17 12:00:00 2026": name, attributes, size, date.
export const SMB_LINE =
  /^ {2}(.+?)\s+([A-Z]*)\s+(\d+)\s+\w{3} \w{3}\s+\d{1,2} \d{2}:\d{2}:\d{2} \d{4}$/u;

// `NT_STATUS_NOT_A_REPARSE_POINT readlink on file \site\a.txt`: why
// smbclient's `readlink` found no link.
export const READLINK_FAILED = /^(NT_STATUS_\w+) readlink on /u;

// `\site\current -> releases/r1`: `readlink` found a link.
export const READLINK_TARGET = /^\\.* -> /u;

// Any other error smbclient printed, such as `allinfo`'s.
export const SMB_ERROR = /^(NT_STATUS_\w+) /u;

// `attributes: DA (30)`: `allinfo`'s DOS attributes, the last in hex.
export const SMB_ATTRIBUTES = /^attributes: .*\(([0-9a-f]+)\)$/iu;

// The statuses that say a path, or a folder above it, does not exist.
export const SMB_ABSENT = new Set([
  'NT_STATUS_OBJECT_NAME_NOT_FOUND',
  'NT_STATUS_OBJECT_PATH_NOT_FOUND',
  'NT_STATUS_NO_SUCH_FILE',
]);

export const SMB_DIRECTORY = 0x10;
export const SMB_REPARSE_POINT = 0x400;

// Control characters, and the quote character the sftp and smbclient command
// parsers treat specially: a name with one could end a quoted argument early.
// Line and paragraph separators and bidi controls are refused too: names are
// shown to approvers, and those could break a line or reorder what they read.
export const UNSAFE_CHARS =
  // oxlint-disable-next-line no-control-regex
  /[\u0000-\u001f\u007f-\u009f"\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/u;
// oxlint-disable-next-line no-control-regex
export const LINE_BREAK_OR_NUL = /[\u0000\n\r]/u;

export const TAR_BLOCK = 512;
export const TAR_COPY_CHUNK = 1024 * 1024;

/** Entry types: regular files, folders, and the headers that name the next. */
export const TAR_FILE_TYPES = new Set(['0', '\0', '7']);
export const TAR_DIR_TYPE = '5';
export const TAR_GNU_LONG_NAME = 'L';
export const TAR_PAX_TYPES = new Set(['x', 'g']);
