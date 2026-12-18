/** Source kinds as people read them. */
const KIND_LABELS = {
  git: 'git',
  path: 'local folder',
  sftp: 'SFTP',
  scp: 'SCP',
  smb: 'Samba',
};

/** File remote kinds and what each is for, for the add form. */
export const REMOTE_KINDS = [
  { value: 'sftp', label: 'SFTP server' },
  { value: 'scp', label: 'SCP server (no SFTP subsystem)' },
  { value: 'smb', label: 'Samba or Windows share' },
];

/**
 * A project's source kind as people read it.
 *
 * @param {string} kind - `git`, `path`, `sftp`, `scp` or `smb`
 * @returns {string} The label
 */
export const kindLabel = kind =>
  KIND_LABELS[/** @type {keyof typeof KIND_LABELS} */ (kind)] ?? kind;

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
export const splitList = text =>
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
 * The POST /projects/import body for a Git account's repository.
 *
 * @param {{ id: string }} account - The Git account
 * @param {{ path: string, url?: string }} repo - The repository, or the URL
 * typed for it
 * @param {{ name: string, branch: string, setupCommand: string, profile: string, labels: string[], push: boolean, tools: boolean }}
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

const CHANGE_VERBS = { add: 'add', modify: 'change', delete: 'delete' };

/**
 * A write back's whole change list as its approval words it, every delete
 * first, then what it left out: the approval lists only the first files, so
 * this is where an approver reads the rest.
 *
 * @param {{ changes: { path: string, action: string }[], skipped: { path: string, reason: string }[] }}
 * write - The write
 * @returns {{ verb: string, path: string, note?: string }[]} One line per path
 */
export const writeLines = write => [
  ...write.changes
    .filter(change => change.action === 'delete')
    .map(change => ({ verb: 'delete', path: change.path })),
  ...write.changes
    .filter(change => change.action !== 'delete')
    .map(change => ({
      verb:
        CHANGE_VERBS[
          /** @type {keyof typeof CHANGE_VERBS} */ (change.action)
        ] ?? change.action,
      path: change.path,
    })),
  ...write.skipped.map(entry => ({
    verb: 'not written',
    path: entry.path,
    note: entry.reason,
  })),
];
