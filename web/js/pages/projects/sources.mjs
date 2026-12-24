/** Source kinds, and the Git hosts of git projects, as people read them. */
const KIND_LABELS = {
  git: 'git',
  github: 'GitHub',
  gitlab: 'GitLab',
  gitea: 'Gitea or Forgejo',
  path: 'local folder',
  sftp: 'SFTP',
  scp: 'SCP',
  smb: 'Samba',
};

/**
 * The hosts whose kind needs no account to tell, as the daemon's
 * `KNOWN_HOSTS` (a test keeps them equal).
 */
export const KNOWN_HOSTS = /** @type {Record<string, string>} */ ({
  'github.com': 'github',
  'gitlab.com': 'gitlab',
});

/** The icon of each Git host type: a generic host is plain git. */
const HOST_ICONS = /** @type {Record<string, string>} */ ({
  github: 'github',
  gitlab: 'gitlab',
  gitea: 'gitea',
  generic: 'git',
});

const SCP_LIKE = /^(?:[\w.-]+@)?([\w.-]+):(?!\/\/)/u;

/** File remote kinds and what each is for, for the add form. */
export const REMOTE_KINDS = [
  { value: 'sftp', label: 'SFTP server' },
  { value: 'scp', label: 'SCP server (no SFTP subsystem)' },
  { value: 'smb', label: 'Samba or Windows share' },
];

/**
 * A project's source kind, or its Git host's, as people read it.
 *
 * @param {string} kind - `git`, `path`, `sftp`, `scp` or `smb`, or a Git
 * host's `github`, `gitlab` or `gitea`
 * @returns {string} The label
 */
export const kindLabel = kind =>
  KIND_LABELS[/** @type {keyof typeof KIND_LABELS} */ (kind)] ?? kind;

/**
 * The host name of a git URL, port optional: `https://host/…`,
 * `ssh://user@host:port/…` or scp-like `user@host:path`.
 *
 * @param {string} url - A git project's source
 * @param {boolean} [withPort] - Include the port for credential matching
 * @returns {string | null} The host in lower case, or null for a local path
 */
export const gitHostOf = (url, withPort = false) => {
  const scp = SCP_LIKE.exec(url);

  if (scp?.[1] && !url.includes('://')) {
    return scp[1].toLowerCase();
  }

  try {
    const parsed = new URL(url);
    const host = withPort ? parsed.host : parsed.hostname;
    return host.toLowerCase() || null;
  } catch {
    return null;
  }
};

/**
 * A git source's repository: its host, its `owner/repo` path and the web
 * page a host serves it at, for HTTPS, SSH and scp-like remotes alike.
 *
 * @param {string} source - A git project's source
 * @returns {{ host: string, path: string, web: string } | null} The
 * repository, or null for a local path
 */
export const repoOf = source => {
  const host = gitHostOf(source, true);
  if (!host) {
    return null;
  }

  const url = source.includes('://') ? new URL(source) : null;
  const rest = url?.pathname ?? source.slice(source.indexOf(':') + 1);
  const path = rest
    .replace(/^\/+/u, '')
    .replace(/\/+$/u, '')
    .replace(/\.git$/u, '');

  const webHost = url?.protocol === 'ssh:' ? url.hostname.toLowerCase() : host;
  return path ? { host, path, web: `https://${webHost}/${path}` } : null;
};

/**
 * The icon kind of a Git account: its host type's.
 *
 * @param {{ hostType: string }} account - The account
 * @returns {string} `github`, `gitlab`, `gitea` or `git`
 */
export const accountIcon = account => HOST_ICONS[account.hostType] ?? 'git';

/**
 * The icon kind of a project's source, for IntegrationIcon: a git project's
 * host type, from a Git account on its host or the hosts everyone knows,
 * plain git otherwise; any other project's source kind.
 *
 * @param {{ sourceKind: string, source: string }} project - The project
 * @param {{ host: string, hostType: string }[]} [accounts] - The Git
 * accounts, when the dashboard has them
 * @returns {string} The kind, which `kindLabel` words too
 */
export const sourceIcon = (project, accounts = []) => {
  if (project.sourceKind !== 'git') {
    return project.sourceKind;
  }

  const host = gitHostOf(project.source);
  const account = accounts.find(
    item =>
      host !== null && item.host.toLowerCase().replace(/:\d+$/u, '') === host
  );

  if (account) {
    return accountIcon(account);
  }

  return (host && KNOWN_HOSTS[host]) ?? 'git';
};

/**
 * Whether a project's files come from a file remote.
 *
 * @param {{ sourceKind: string }} project - The project
 * @returns {boolean} True for SFTP, SCP and Samba projects
 */
export const isFileProject = project =>
  ['sftp', 'scp', 'smb'].includes(project.sourceKind);

/**
 * A project name from the last segment of a folder or repository, as
 * `vespiary projects import` makes it.
 *
 * @param {string} from - A folder, `owner/repo` or a remote's name
 * @returns {string} A lower-case name, possibly empty
 */
export const projectNameFrom = from => {
  const last =
    from
      .replace(/\.git$/u, '')
      .split('/')
      .filter(Boolean)
      .at(-1) ?? '';

  return last
    .toLowerCase()
    .replaceAll(/[^a-z0-9._-]+/gu, '-')
    .replace(/^[^a-z0-9]+/u, '')
    .slice(0, 63);
};

/**
 * A folder inside another, `/` separated; '' is the remote root.
 *
 * @param {string} parent - The folder, '' for the root
 * @param {string} name - The entry's name
 * @returns {string} The path
 */
export const childPath = (parent, name) =>
  parent ? `${parent}/${name}` : name;

/**
 * The folder above a path.
 *
 * @param {string} path - A path, '' for the root
 * @returns {string} Its parent, '' at the top
 */
export const parentPath = path => path.split('/').slice(0, -1).join('/');

/**
 * The comma-separated globs of a text field, trimmed.
 *
 * @param {string} text - The field
 * @returns {string[]} The globs
 */
const splitList = text =>
  text
    .split(',')
    .map(item => item.trim())
    .filter(Boolean);

/**
 * A file project's sync options as the forms edit them, every field text.
 *
 * @typedef {{ exclude: string, maxAgeMin: string, maxBytes: string, maxFiles: string, timeoutSec: string }} SyncDraft
 */

const SYNC_NUMBERS = /** @type {const} */ ([
  'maxAgeMin',
  'maxBytes',
  'maxFiles',
  'timeoutSec',
]);

/**
 * The sync options of a draft: empty fields left out, so they take the
 * defaults.
 *
 * @param {Partial<SyncDraft>} draft - The draft
 * @returns {Record<string, unknown>} The options
 */
export const syncBody = draft => {
  /** @type {Record<string, unknown>} */
  const sync = {};

  for (const key of SYNC_NUMBERS) {
    const text = (draft[key] ?? '').trim();

    if (text !== '') {
      sync[key] = Number(text);
    }
  }

  const exclude = splitList(draft.exclude ?? '');

  if (exclude.length > 0) {
    sync.exclude = exclude;
  }

  return sync;
};

/**
 * A project's sync options as a draft for the edit form.
 *
 * @param {Record<string, any> | undefined} sync - The project's options
 * @returns {SyncDraft} The draft
 */
export const syncDraft = (sync = {}) => ({
  exclude: (sync.exclude ?? []).join(', '),
  maxAgeMin: sync.maxAgeMin === undefined ? '' : String(sync.maxAgeMin),
  maxBytes: sync.maxBytes === undefined ? '' : String(sync.maxBytes),
  maxFiles: sync.maxFiles === undefined ? '' : String(sync.maxFiles),
  timeoutSec: sync.timeoutSec === undefined ? '' : String(sync.timeoutSec),
});

/**
 * The POST /projects body for a folder on a file remote.
 *
 * @param {{ id: string, kind: string }} remote - The file remote
 * @param {{ path: string, name: string, setupCommand: string, exclude: string, maxAgeMin: string, labels: string[] }}
 * draft - The folder ('' for the root) and the settings
 * @returns {Record<string, unknown>} The body
 */
export const fileProjectBody = (remote, draft) => {
  const sync = syncBody(draft);

  return {
    name: draft.name.trim(),
    sourceKind: remote.kind,
    remote: remote.id,
    source: draft.path || '.',
    ...(Object.keys(sync).length > 0 ? { sync } : {}),
    ...(draft.setupCommand.trim()
      ? { setupCommand: draft.setupCommand.trim() }
      : {}),
    ...(draft.labels.length > 0 ? { labels: draft.labels } : {}),
  };
};

/**
 * The POST /sources/remotes body from the add form: empty fields left out,
 * the port as a number, the credential the kind takes.
 *
 * @param {Record<string, string>} draft - The form's fields
 * @returns {Record<string, unknown>} The body
 */
export const remoteBody = draft => {
  const smb = draft.kind === 'smb';
  /** @type {Record<string, unknown>} */
  const body = {
    name: draft.name.trim(),
    kind: draft.kind,
    host: draft.host.trim(),
    user: draft.user.trim(),
  };

  if (draft.port.trim()) {
    body.port = Number(draft.port);
  }

  if (draft.root.trim()) {
    body.root = draft.root.trim();
  }

  if (smb) {
    body.share = draft.share.trim();
    body.protection = draft.protection;

    if (draft.domain.trim()) {
      body.domain = draft.domain.trim();
    }
  }

  if (!smb && draft.privateKey.trim()) {
    body.privateKey = draft.privateKey;
  } else if (draft.password) {
    body.password = draft.password;
  }

  return body;
};

/**
 * The PATCH /sources/remotes/:id body from what was edited: the port as a
 * number, and an emptied field as what it is without a value.
 *
 * @param {Record<string, string>} edited - The edited fields
 * @returns {Record<string, unknown>} The body
 */
export const remoteChanges = edited => {
  const { port, root, domain, privateKey, password, ...fields } = edited;
  const plain = Object.entries(fields).map(([key, text]) => [key, text.trim()]);

  return {
    ...Object.fromEntries(plain),
    ...(port === undefined ? {} : { port: port.trim() ? Number(port) : null }),
    ...(root === undefined ? {} : { root: root.trim() || '.' }),
    ...(domain === undefined ? {} : { domain: domain.trim() || null }),
    ...(privateKey ? { privateKey } : {}),
    ...(password ? { password } : {}),
  };
};

/**
 * The POST /projects/import body for a Git account's repository.
 *
 * @param {{ id: string }} account - The Git account
 * @param {{ path: string, url?: string }} repo - The repository, or the URL
 * typed for it
 * @param {{ name: string, branch: string, setupCommand: string, profile: string, labels: string[], push: boolean | undefined, tools: boolean }}
 * draft - The settings
 * @returns {Record<string, unknown>} The body
 */
export const gitImportBody = (account, repo, draft) => ({
  account: account.id,
  repo: repo.url ?? repo.path,
  name: draft.name.trim(),
  ...(draft.branch ? { branch: draft.branch } : {}),
  ...(draft.setupCommand.trim()
    ? { setupCommand: draft.setupCommand.trim() }
    : {}),
  ...(draft.profile ? { profile: draft.profile } : {}),
  ...(draft.labels.length > 0 ? { labels: draft.labels } : {}),
  pushBranches: draft.push,
  tools: draft.tools,
});

/**
 * The key offered first for pinning: ed25519 where the server has one, since
 * that is the fingerprint admins most often have at hand.
 *
 * @param {{ type: string, fingerprint: string }[]} keys - The scanned keys
 * @returns {string} Its fingerprint, or '' with no keys
 */
export const preferredKey = keys =>
  (keys.find(key => key.type === 'ssh-ed25519') ?? keys[0])?.fingerprint ?? '';

/**
 * Which scanned key a pin goes to: the pasted fingerprint when there is one,
 * which must be among the keys, else the chosen one.
 *
 * @param {{ type: string, fingerprint: string }[]} keys - The scanned keys
 * @param {{ chosen: string, pasted: string }} pick - The radio choice and the
 * pasted fingerprint
 * @returns {string | null} The fingerprint, or null when the pasted one is
 * not offered
 */
export const pickedKey = (keys, { chosen, pasted }) => {
  const wanted = pasted.trim();

  if (!wanted) {
    return chosen;
  }

  return keys.some(key => key.fingerprint === wanted) ? wanted : null;
};
