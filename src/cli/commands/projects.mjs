import { invalid } from '#core/errors.mjs';
import { effectivePolicy } from '#git/policy.mjs';

import { enc, list } from '../arguments.mjs';
import { PROJECT_KEYS } from '../constants.mjs';
import { bind, clientOptions, optionPath } from '../context.mjs';
import { parseBoolean } from '../values.mjs';
import { checksOfProject } from './project-checks.mjs';
import { registerGitBrowseCommands } from './project-git.mjs';
import { registerImportCommands } from './project-import.mjs';
import { registerProjectSourceCommands } from './project-sources.mjs';
import { registerWriteCommand } from './project-writes.mjs';

/** @import { Command } from 'commander' */
/** @import { Column, CommandContext, Io } from '../types.d.ts' */

const NULLABLE_KEYS = new Set(['defaultBranch', 'setupCommand']);
const SYNC_PREFIX = 'sync.';

/** @type {Column[]} */
const PROJECT_COLUMNS = [
  { key: 'name' },
  { key: 'sourceKind', label: 'kind' },
  { key: 'source', max: 60 },
  { key: 'defaultBranch', label: 'branch' },
  { key: 'pushBranches', label: 'push', format: 'yesNo' },
  { key: 'labels' },
];

/**
 * Parses the value of `projects set` for a field.
 *
 * @param {string} key - The project field
 * @param {string} raw - The value argument
 * @returns {unknown} The typed value
 */
const projectValue = (key, raw) => {
  if (key === 'pushBranches' || key === 'reviewInstall') {
    return parseBoolean(raw);
  }

  if (key === 'jobBranchPatterns') {
    return ['null', ''].includes(raw)
      ? []
      : raw.split(',').map(value => value.trim());
  }

  if (key === 'labels') {
    return raw
      .split(',')
      .map(label => label.trim())
      .filter(Boolean);
  }

  if (key === 'providerOverrides' || key === 'sync') {
    if (key === 'sync' && (raw === '' || raw === 'null')) {
      return {};
    }

    try {
      return JSON.parse(raw);
    } catch {
      throw invalid(`${key} must be JSON`);
    }
  }

  if (NULLABLE_KEYS.has(key) && (raw === '' || raw === 'null')) {
    return null;
  }

  return raw;
};

/**
 * A file project's sync options with one field set: `exclude` takes globs
 * a,b; the limits a whole number; null or '' goes back to the default.
 *
 * @param {Record<string, unknown>} sync - The current options
 * @param {string} field - The field
 * @param {string} raw - The value argument
 * @returns {Record<string, unknown>} The options
 */
const syncWith = (sync, field, raw) => {
  const { [field]: _old, ...rest } = sync;

  if (raw === '' || raw === 'null') {
    return rest;
  }

  if (field === 'exclude') {
    return {
      ...rest,
      exclude: raw
        .split(',')
        .map(glob => glob.trim())
        .filter(Boolean),
    };
  }

  const value = Number(raw);

  if (!Number.isInteger(value)) {
    throw invalid(`sync.${field} must be a whole number`);
  }

  return { ...rest, [field]: value };
};

/**
 * Registers a project from a git URL or a local folder.
 *
 * @param {CommandContext} ctx - The command context
 * @param {string} name - The project name
 * @returns {Promise<void>}
 */
const addProject = async (ctx, name) => {
  const { opts } = ctx;

  if (Boolean(opts.git) === Boolean(opts.path)) {
    throw invalid('give exactly one of --git <url> or --path <dir>');
  }

  const client = await ctx.client();
  const project = await client.post('/projects', {
    name,
    sourceKind: opts.git ? 'git' : 'path',
    source: opts.git ?? optionPath(ctx, 'path'),
    ...(opts.branch ? { defaultBranch: opts.branch } : {}),
    ...(opts.push === undefined ? {} : { pushBranches: opts.push }),
    ...(opts.setup ? { setupCommand: opts.setup } : {}),
    ...(opts.label ? { labels: opts.label } : {}),
  });

  ctx.out.result(project, () => {
    ctx.out.success(`added project ${project.name} (${project.source})`);

    if (project.warning) {
      ctx.out.warn(project.warning);
    }

    if (project.sourceKind === 'path') {
      ctx.out.info(
        'Use your own folder only for jobs you trust; --git <url> is safer, as jobs then work in a clone.'
      );
    }
  });
};

/**
 * Changes one project field.
 *
 * @param {CommandContext} ctx - The command context
 * @param {string} name - The project
 * @param {string} keyArg - The field, or its short name
 * @param {string} raw - The value argument
 * @returns {Promise<void>}
 */
const setProject = async (ctx, name, keyArg, raw) => {
  const key = Object.hasOwn(PROJECT_KEYS, keyArg) ? PROJECT_KEYS[keyArg] : null;

  if (!key) {
    throw invalid(
      `unknown project key ${keyArg} (one of ${Object.keys(PROJECT_KEYS).join(', ')})`
    );
  }

  const client = await ctx.client();
  let body = { [key]: projectValue(key, raw) };

  if (key === 'jobBranchPatterns') {
    const current = await client.get(`/projects/${enc(name)}`);
    body = {
      expectedVersion: current.version,
      providerOverrides: {
        ...current.providerOverrides,
        jobBranchPatterns: body[key],
      },
    };
  }

  // One sync field: the others are kept, since PATCH replaces `sync`.
  if (key.startsWith(SYNC_PREFIX)) {
    const current = await client.get(`/projects/${enc(name)}`);

    body = {
      expectedVersion: current.version,
      sync: syncWith(current.sync ?? {}, key.slice(SYNC_PREFIX.length), raw),
    };
  }

  const project = await client.patch(`/projects/${enc(name)}`, body);

  ctx.out.result(project, () =>
    ctx.out.success(`${project.name}.${key} updated`)
  );
};

/**
 * Registers `projects ls`, `show` and `add`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} projects - The `projects` command
 * @returns {void}
 */
const registerListAndAdd = (io, projects) => {
  const ls = projects.command('ls').alias('list').description('list projects');

  bind(io, clientOptions(ls), async ctx => {
    const client = await ctx.client();
    const body = await client.get('/projects');

    ctx.out.result(body, data =>
      ctx.out.table(data.projects, PROJECT_COLUMNS, { empty: 'no projects' })
    );
  });

  const show = projects
    .command('show')
    .argument('<name>', 'project name')
    .description('show a project');

  bind(io, clientOptions(show), async (ctx, name) => {
    const client = await ctx.client();
    const project = await client.get(`/projects/${enc(name)}`);

    ctx.out.result(project);
  });

  const add = projects
    .command('add')
    .argument('<name>', 'lower-case name (letters, digits, . - _)')
    .option('--git <url>', 'git URL (https, ssh, git@host:org/repo)')
    .option('--path <dir>', 'a local folder (git repo or not)')
    .option('--branch <name>', 'default base branch')
    .option('--push', 'push job branches to the remote')
    .option('--no-push', 'keep job branches local')
    .option(
      '--setup <command>',
      'command run in each new worktree (e.g. npm ci)'
    )
    .option('--label <labels>', 'node labels jobs of this project need', list)
    .description('register a project');

  bind(io, clientOptions(add), addProject);
};

/** @type {Column[]} */
const MEMBER_COLUMNS = [
  { key: 'name' },
  {
    key: 'roles',
    /**
     * @param {any} row - A member
     * @returns {string} The cell
     */
    get: row =>
      row.groups
        .map(
          (/** @type {any} */ group) =>
            `${group.name ?? 'own permissions'}${group.everywhere ? ' (every project)' : ''}`
        )
        .join(', '),
  },
  { key: 'id' },
];

/**
 * Registers `projects members`.
 *
 * @param {Io} io - Streams
 * @param {Command} projects - Parent command
 * @returns {void}
 */
const registerMembers = (io, projects) => {
  const members = projects
    .command('members')
    .argument('<name>', 'project name')
    .description('list who has a role in a project');

  bind(io, clientOptions(members), async (ctx, name) => {
    const client = await ctx.client();
    const body = await client.get(`/projects/${enc(name)}/members`);

    ctx.out.result(body, data =>
      ctx.out.table(data.members, MEMBER_COLUMNS, { empty: 'no members' })
    );
  });
};

/**
 * Register project policy reads, writes and cleanup.
 * @param {Io} io - Streams
 * @param {Command} projects - Parent command
 */
const registerPolicy = (io, projects) => {
  const policy = projects
    .command('policy')
    .argument('[project]', 'project name, omitted for global defaults')
    .option(
      '--set <json>',
      'replace project overrides or patch global defaults'
    )
    .option('--cleanup', 'preview the cleanup of landed branches')
    .option('--restore <branch>', 'restore a deleted job branch')
    .option('--confirm <digest>', 'apply the reviewed cleanup plan')
    .description('inspect or change Git policy');
  bind(io, clientOptions(policy), async (ctx, name) => {
    const client = await ctx.client();
    const { cleanup, confirm, restore, set } = ctx.opts;
    if (cleanup || confirm || restore) {
      if (!name || set) {
        throw invalid('Cleanup requires a project and no --set');
      }
      const plan = await client.post('/git/cleanup', {
        project: name,
        confirm,
        restore,
      });
      ctx.out.result(plan);
      return;
    }
    let project;
    if (name) {
      project = await client.get(`/projects/${enc(name)}`);
    }
    if (set !== undefined) {
      const value = projectValue('providerOverrides', set);
      let saved;
      if (project) {
        saved = await client.patch(`/projects/${enc(name)}`, {
          // All overrides are sent back, so only for the version read.
          expectedVersion: project.version,
          providerOverrides: { ...project.providerOverrides, gitPolicy: value },
        });
      } else {
        saved = await client.patch('/settings/gitPolicy', value);
      }
      ctx.out.result(saved);
      return;
    }
    const entry = await client.get('/settings/gitPolicy');
    ctx.out.result(
      effectivePolicy(entry.value, project?.providerOverrides ?? {})
    );
  });
};

/**
 * Registers `vespiary projects`: repositories and folders the swarm works on.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} program - The root command
 * @returns {void}
 */
export const registerProjectCommands = (io, program) => {
  const projects = program
    .command('projects')
    .description('repositories and folders the swarm works on');

  registerCi(io, projects);
  registerPolicy(io, projects);
  registerListAndAdd(io, projects);
  registerMembers(io, projects);
  registerImportCommands(io, projects);
  registerWriteCommand(io, projects);
  registerGitBrowseCommands(io, projects);
  registerProjectSourceCommands(io, projects);

  const set = projects
    .command('set')
    .argument('<name>', 'project name')
    .argument('<key>', Object.keys(PROJECT_KEYS).join('|'))
    .argument(
      '<value>',
      'booleans on/off, labels, jobBranchPatterns and exclude a,b, providerOverrides and sync JSON, null clears'
    )
    .description('change one project field');

  bind(io, clientOptions(set), setProject);

  const rm = projects
    .command('rm')
    .alias('remove')
    .argument('<name>', 'project name')
    .description('unregister a project');

  bind(io, clientOptions(rm, { yes: true }), async (ctx, name) => {
    const client = await ctx.client();
    const current = await client.get(`/projects/${enc(name)}`);
    await ctx.confirm(
      `Remove project ${current.name} (${current.id})? (clones and worktrees are left on disk for the janitor)`
    );

    await client.delete(`/projects/${enc(current.id)}`);
    ctx.out.result({ name, deleted: true }, () =>
      ctx.out.success(`removed ${name}`)
    );
  });
};

/** @param {Io} io - Streams
 * @param {Command} projects - Parent */
function registerCi(io, projects) {
  const checks = projects
    .command('checks')
    .argument('<name>', 'project name')
    .description(
      'show how the checks of a project do, and what may be left out'
    )
    .option('--everything', 'run every check before landing')
    .option('--leave-out', 'leave out what a change does not need')
    .option(
      '--set <check=when...>',
      'when one check runs: always, when-it-matters or after-landing'
    )
    .option(
      '--without-you <check=yes|no...>',
      'whether one check may be left out of work that lands without you; yes only on the dashboard'
    );
  bind(io, clientOptions(checks), checksOfProject);
  const ci = projects
    .command('ci')
    .argument('<name>', 'project name')
    .description('show CI, refresh, queue a fix or leave red steps')
    .option('--refresh', 'refresh CI')
    .option('--job <id>', 'refresh a published job')
    .option('--fix <sha>', 'queue a fix for this failing commit')
    .option(
      '--leave <id...>',
      'stop repairs and messages for these red steps until they pass'
    );
  bind(io, clientOptions(ci), async (ctx, name) => {
    const client = await ctx.client();
    const path = `/projects/${enc(name)}`;
    const { refresh, fix, job, leave } = ctx.opts;
    if ([refresh || job, fix, leave].filter(Boolean).length > 1) {
      throw invalid('Choose one of --fix, --refresh and --leave');
    }
    if (leave) {
      const left = await client.post(`${path}/ci/leave`, { steps: leave });
      ctx.out.result(left);
      return;
    }
    if (fix || refresh || job) {
      const response = await client.post(
        `${path}/ci/${fix ? 'fix' : 'refresh'}`,
        fix ? { sha: fix } : { jobId: job }
      );
      ctx.out.result(response);
      return;
    }
    const p = await client.get(path);
    ctx.out.result(p.ci ?? null);
  });
}
