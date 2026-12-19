import { choice, enc, examples, intArg, list } from '../arguments.mjs';
import { bind, clientOptions } from '../context.mjs';
import { GIT_SOURCE, importGitRepo } from './project-git.mjs';

/** @import { Command } from 'commander' */
/** @import { Column, CommandContext, Io } from '../types.d.ts' */

/** The prefix of a file remote's integration id. */
const FILE_SOURCE = 'file:';

const WRITE_STATES = [
  'pending',
  'applying',
  'applied',
  'conflict',
  'failed',
  'denied',
];

/**
 * How many files a write changes.
 *
 * @param {any} row - The write
 * @returns {number} The count
 */
const filesCell = row => row.changes.length;

/**
 * The paths a write found changed on the remote.
 *
 * @param {any} row - The write
 * @returns {string} The cell
 */
const conflictsCell = row => row.conflicts.join(', ');

/** @type {Column[]} */
const WRITE_COLUMNS = [
  { key: 'id' },
  { key: 'state' },
  { key: 'job', from: 'jobId' },
  { key: 'files', get: filesCell, align: 'right' },
  { key: 'conflicts', get: conflictsCell, max: 40 },
  { key: 'created', from: 'createdAt', format: 'time' },
];

/** @type {Column[]} */
const SKIPPED_COLUMNS = [{ key: 'path', max: 80 }, { key: 'reason' }];

/**
 * The last segment of a path or repository, as a project name.
 *
 * @param {string} from - A folder or `owner/repo`
 * @returns {string} A lower-case name
 */
const nameFrom = from => {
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
 * Creates a project from a folder on a file remote, or from a Git account's
 * repository with `git:<account>`.
 *
 * @param {CommandContext} ctx - The command context
 * @param {string} source - The file remote, or `git:<account>`
 * @param {string} path - The folder under its root, or the repository
 * @returns {Promise<void>}
 */
const importProject = async (ctx, source, path) => {
  if (source.startsWith(GIT_SOURCE)) {
    await importGitRepo(ctx, source, path);

    return;
  }

  const { opts } = ctx;
  const client = await ctx.client();
  // `file:<remote>` is the remote's integration id, as `integrations ls`
  // shows it.
  const ref = source.startsWith(FILE_SOURCE)
    ? source.slice(FILE_SOURCE.length)
    : source;
  const remote = await client.get(`/sources/remotes/${enc(ref)}`);
  const folder = path.replaceAll(/^\/+|\/+$/gu, '') || '.';
  const name = opts.name ?? nameFrom(folder === '.' ? remote.name : folder);
  const sync = {
    ...(opts.maxAge === undefined ? {} : { maxAgeMin: opts.maxAge }),
    ...(opts.exclude ? { exclude: opts.exclude } : {}),
  };
  const project = await client.post('/projects', {
    name,
    sourceKind: remote.kind,
    remote: remote.id,
    source: folder,
    ...(Object.keys(sync).length > 0 ? { sync } : {}),
    ...(opts.setup ? { setupCommand: opts.setup } : {}),
    // The remote's labels are where its projects start, as in the dashboard.
    labels: opts.label ?? remote.labels,
  });

  ctx.out.result(project, () =>
    ctx.out.success(
      `imported ${remote.name}:${folder} as project ${project.name}; changes go back only after an approval`
    )
  );
};

/**
 * Shows what the last pull of a file project found: when, how much, and the
 * paths it left out.
 *
 * @param {CommandContext} ctx - The command context
 * @param {string} name - The project
 * @returns {Promise<void>}
 */
const showSnapshot = async (ctx, name) => {
  const client = await ctx.client();
  const body = await client.get(`/projects/${enc(name)}/snapshot`);
  const { snapshot } = body;

  ctx.out.result(body, () => {
    if (!snapshot) {
      ctx.out.line(`${name}: never pulled`);

      return;
    }

    ctx.out.line(
      `${name}: ${snapshot.files} files, ${snapshot.bytes} bytes at ${snapshot.commit.slice(0, 12)}, pulled ${new Date(snapshot.pulledAt).toISOString()}`
    );
    ctx.out.table(snapshot.skipped, SKIPPED_COLUMNS, {
      empty: 'nothing skipped',
    });
  });
};

/**
 * Pulls a file project's snapshot now and says what it found.
 *
 * @param {CommandContext} ctx - The command context
 * @param {string} name - The project
 * @returns {Promise<void>}
 */
const pullProject = async (ctx, name) => {
  const client = await ctx.client();
  const body = await client.post(`/projects/${enc(name)}/pull`, {});
  const { snapshot } = body;
  const skipped = snapshot.skipped.length
    ? `, ${snapshot.skipped.length} skipped`
    : '';

  ctx.out.result(body, () =>
    ctx.out.success(
      `${name}: ${snapshot.files} files, ${snapshot.changed ? 'new snapshot' : 'unchanged'} (${snapshot.commit.slice(0, 12)})${skipped}`
    )
  );
};

/**
 * Lists writes back to file remotes.
 *
 * @param {CommandContext} ctx - The command context
 * @returns {Promise<void>}
 */
const listWrites = async ctx => {
  const client = await ctx.client();
  const query = new URLSearchParams();

  if (ctx.opts.project) {
    query.set('project', ctx.opts.project);
  }

  if (ctx.opts.state) {
    query.set('state', ctx.opts.state);
  }

  if (ctx.opts.before) {
    query.set('before', ctx.opts.before);
  }
  const body = await client.get(`/sources/writes?${query}`);

  ctx.out.result(body, data =>
    ctx.out.table(data.writes, WRITE_COLUMNS, { empty: 'no writes' })
  );
};

/**
 * Registers `projects import`, `pull`, `snapshot` and `writes`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} projects - The `projects` command
 * @returns {void}
 */
export const registerImportCommands = (io, projects) => {
  const importCommand = projects
    .command('import')
    .argument(
      '<source>',
      'a file remote (projects sources ls, or file:<remote>), or git:<account> (git accounts ls)'
    )
    .argument('[path]', 'folder under its root, or owner/repo or URL', '.')
    .option('--name <name>', 'project name (default: the last path segment)')
    .option('--branch <name>', 'git: default base branch')
    .option('--profile <name>', 'git: commit profile (default: the host’s)')
    .option(
      '--tools',
      'git: give jobs gh (GitHub App) or glab (GitLab token) with a per-job token'
    )
    .option('--push', 'git: push job branches')
    .option('--no-push', 'git: keep job branches local')
    .option('--setup <command>', 'command run in each new worktree')
    .option(
      '--label <labels>',
      "node labels jobs of this project need (default: the file remote's)",
      list
    )
    .option(
      '--max-age <min>',
      'reuse a snapshot younger than this',
      intArg({ min: 0, max: 10_080 })
    )
    .option(
      '--exclude <globs>',
      'paths left out of the snapshot and never written back (e.g. node_modules,*.log)',
      list
    )
    .description(
      "create a project from a folder on a file remote or a git account's repository"
    );

  examples(importCommand, [
    'vespiary projects import web public --name site --exclude cache,*.log',
    'vespiary projects import git:work octo/site --branch main --push',
  ]);
  bind(io, clientOptions(importCommand), importProject);
  registerSnapshotCommands(io, projects);
};

/**
 * Registers `projects pull`, `snapshot` and `writes`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} projects - The `projects` command
 * @returns {void}
 */
const registerSnapshotCommands = (io, projects) => {
  const pull = projects
    .command('pull')
    .argument('<name>', 'a file project')
    .description("pull a file project's snapshot now");

  bind(io, clientOptions(pull), pullProject);

  const snapshot = projects
    .command('snapshot')
    .argument('<name>', 'a file project')
    .description("show a file project's last pull and the paths it left out");

  bind(io, clientOptions(snapshot), showSnapshot);

  const writes = projects
    .command('writes')
    .option('--before <id>', 'writes older than this id')
    .option('--project <name>', 'one project')
    .option(
      '--state <state>',
      WRITE_STATES.join('|'),
      choice(WRITE_STATES, 'state')
    )
    .description('writes back to file remotes and their approvals');

  bind(io, clientOptions(writes), listWrites);
};
