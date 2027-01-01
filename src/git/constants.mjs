import { MAX_COMMAND_OUTPUT_BYTES, MINUTE_MS } from '#core/constants.mjs';

export const HOST_TYPES = /** @type {const} */ ([
  'github',
  'gitlab',
  'gitea',
  'generic',
]);

export const ACCOUNT_METHODS = /** @type {const} */ ([
  'github-app',
  'token',
  'oauth',
  'ssh',
  'cli',
]);

export const SIGNING_KINDS = /** @type {const} */ ([
  'none',
  'signer',
  'ssh',
  'gpg',
]);

export const GITHUB_API = 'https://api.github.com';
export const GITHUB_WEB = 'https://github.com';

/** Hosts whose type and API need no configuration. */
export const KNOWN_HOSTS = Object.freeze({
  'github.com': { type: 'github', apiUrl: GITHUB_API },
  'gitlab.com': { type: 'gitlab', apiUrl: 'https://gitlab.com/api/v4' },
});

/** The HTTPS username each method uses when the account names none. */
export const HTTPS_USERNAMES = Object.freeze({
  'github-app': 'x-access-token',
  github: 'x-access-token',
  gitlab: 'oauth2',
  gitea: 'git',
  generic: 'git',
});

/**
 * What a credential needs on each host type to clone and push, shown when a
 * test finds it missing.
 */
export const REQUIRED_PERMISSIONS = Object.freeze({
  'github-app': ['Contents: read and write', 'Metadata: read'],
  'github-token': [
    'fine-grained: Contents read and write, Metadata read (classic: repo)',
  ],
  gitlab: ['scope write_repository', 'role Developer or higher'],
  gitea: ['scope write:repository'],
  generic: ['read and write access to the repository'],
});

/**
 * What the daemon's own installation token asks for: clone, fetch and push,
 * nothing else.
 */
export const APP_TRANSPORT_PERMISSIONS = Object.freeze({
  contents: 'write',
  metadata: 'read',
});

/**
 * What gh's installation token in a job asks for: open pull requests, but not
 * push, so an agent cannot go around the daemon's branch, push and signing.
 */
export const APP_TOOLS_PERMISSIONS = Object.freeze({
  contents: 'read',
  metadata: 'read',
  pull_requests: 'write',
});

/**
 * The scopes of the GitLab project access token glab gets: `api` alone, since
 * glab talks to the API only (it does not add `write_repository`).
 */
export const GITLAB_TOOLS_SCOPES = Object.freeze(['api']);

/** Everything a request to a host may take. */
export const HOST_TIMEOUT_MS = 20_000;

/** git ls-remote and ssh probes. */
export const PROBE_TIMEOUT_MS = 30_000;

/** Signing one payload, key import included. */
export const SIGN_TIMEOUT_MS = 30_000;

/** Key generation (GPG can be slow on a fresh home). */
export const KEYGEN_TIMEOUT_MS = 60_000;

/** The largest payload `POST /git/sign` takes: a commit or tag object. */
export const MAX_SIGN_BYTES = 512 * 1024;

/**
 * How many commits of one job Vespiary writes again. With an OpenPGP key they
 * take about half a minute.
 */
export const MAX_FINAL_COMMITS = 1000;

/**
 * How long a public key listing that has the key, or the login of a GitHub
 * user id, is reused. A listing without the key is read again, so a key just
 * registered shows at once.
 */
export const KEY_CACHE_MS = 10 * MINUTE_MS;

/** A token that expires within this is reported by doctor. */
export const EXPIRY_WARNING_MS = 14 * 24 * 60 * MINUTE_MS;

/** An OAuth token refreshed when it has less than this left. */
export const REFRESH_BEFORE_MS = 10 * MINUTE_MS;

/** A GitHub App JWT: backdated for clock skew, short-lived. */
export const APP_JWT_BACKDATE_SEC = 60;
export const APP_JWT_TTL_SEC = 9 * 60;

/** The kv namespace of tokens minted per job, revoked when it ends. */
export const MINTED_NAMESPACE = 'git.minted';

/** The kv key recording the one-time migration from executor settings. */
export const MIGRATED_KEY = ['git', 'migrated'];

/** Where the daemon keeps its git helper files, below VESPIARY_HOME. */
export const GIT_DIR = 'git';

/** The environment variables the credential helper reads. */
export const ASKPASS_USER_ENV = 'VESPIARY_GIT_USERNAME';
export const ASKPASS_PASSWORD_ENV = 'VESPIARY_GIT_PASSWORD';

/** The signing shim git runs, below VESPIARY_HOME/bin. */
export const GIT_SIGN_PROGRAM = 'vespiary-git-sign';

/** Device flows: how long one may run and how many at once. */
export const DEVICE_MAX_ACTIVE = 8;
export const DEVICE_RETAIN_MS = 10 * MINUTE_MS;
export const DEVICE_DEFAULT_INTERVAL_SEC = 5;

/**
 * gh and glab sign-ins: where their logins live below the git directory, how
 * long the CLI may take to show its code, how long the person has to enter
 * it, how often the CLI is checked, and how long reading a token may take.
 */
export const CLI_LOGINS_DIR = 'cli-logins';
export const CLI_LOGIN_CODE_WAIT_MS = 30_000;
export const CLI_LOGIN_TIMEOUT_MS = 15 * MINUTE_MS;
// Short, so a code sent to somebody else is soon of no use.
export const LINK_SIGN_IN_TIMEOUT_MS = 5 * MINUTE_MS;
export const CLI_LOGIN_POLL_MS = 2000;

/** Remaining lifetime reserved for satellite delivery and residual clock skew. */
export const CLI_MARGIN_MS = MINUTE_MS;
export const CLI_TOKEN_TIMEOUT_MS = 20_000;

/** The OpenPGP status line git looks for. */
export const GPG_SIG_CREATED =
  /^\[GNUPG:\] SIG_CREATED D \d{1,3} \d{1,3} 00 \d{1,12} (?:[A-F0-9]{40}|[A-F0-9]{64})\n?$/;

/** The default scopes asked for: enough to clone, push and see the user. */
export const DEFAULT_SCOPES = {
  github: 'repo read:user',
  gitlab: 'read_user write_repository',
};

export const WORKFLOW_PERMISSION =
  'Grant the project account Workflows read and write on GitHub (classic PAT or OAuth scope: workflow).';

/** The longest patch of one file a diff returns, cut beyond it. */
export const MAX_PATCH_BYTES = 512 * 1024;

/**
 * Both versions of a file together above this are not compared at all. A
 * patch can be twice its input, a sign on every line, and git's output must
 * fit in `MAX_COMMAND_OUTPUT_BYTES`.
 */
export const MAX_DIFF_INPUT_BYTES = MAX_COMMAND_OUTPUT_BYTES / 4;

/** GitHub logins have a shorter limit and cannot start or end in a dash. */
export const GITHUB_LOGIN = /^[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?$/iu;
export const HOST_LOGIN = /^[a-z\d_][a-z\d_.-]{0,254}$/iu;
export const HOST_IDENTIFIER = /^[\w.:-]{1,128}$/;
export const HOST_SCOPE = /^[a-z\d_:-]{1,100}$/iu;
