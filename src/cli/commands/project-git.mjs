import { enc, intArg } from '../arguments.mjs';
import { bind, clientOptions } from '../context.mjs';
import { jobToolsCell } from './git-accounts.mjs';
import { profileOption } from './git-profiles.mjs';

/** @import { Command } from 'commander' */
/** @import { Column, CommandContext, Io } from '../types.d.ts' */

/** The prefix that names a Git account as an import source. */
export const GIT_SOURCE = 'git:';

/**
 * Whether the credential can push to a repository, as a cell.
 *
 * @param {any} row - The repository
 * @returns {string} yes, no or ?
 */
const pushCell = row => {
  if (row.canPush === null) {
    return '?';
  }

  return row.canPush ? 'yes' : 'no';
};

/** @type {Column[]} */
const REPO_COLUMNS = [
  { key: 'path' },
  { key: 'branch', from: 'defaultBranch' },
  { key: 'private', format: 'yesNo' },
  { key: 'push', get: pushCell },
  { key: 'description', max: 50 },
];

/** @type {Column[]} */
const ACCOUNT_COLUMNS = [
  { key: 'label' },
  { key: 'host' },
  { key: 'type', from: 'hostType' },
  { key: 'method' },
  { key: 'lists', format: 'yesNo' },
  { key: 'tools', get: jobToolsCell },
];

/**
 * The last segment of a repository, as a project name.
 *
 * @param {string} repo - `owner/repo` or a URL
 * @returns {string} A lower-case name
 */
const nameFrom = repo => {
  const last =
    repo
      .replace(/\.git$/u, '')
      .split(/[/:]/u)
      .filter(Boolean)
      .at(-1) ?? '';

  return last
    .toLowerCase()
    .replaceAll(/[^a-z0-9._-]+/gu, '-')
    .replace(/^[^a-z0-9]+/u, '')
    .slice(0, 63);
};

/**
 * Creates a project from a Git account's repository, mapped to the account.
 *
 * @param {CommandContext} ctx - The command context
 * @param {string} source - `git:<account>`
 * @param {string} repo - `owner/repo`, GitLab's id, or a URL
 * @returns {Promise<void>}
 */
export const importGitRepo = async (ctx, source, repo) => {
  const { opts } = ctx;
  const account = source.slice(GIT_SOURCE.length);
  const client = await ctx.client();
  const profile = await profileOption(client, opts.profile);
  const project = await client.post('/projects/import', {
    account,
    repo,
    name: opts.name ?? nameFrom(repo),
    ...(opts.branch ? { branch: opts.branch } : {}),
    ...(opts.setup ? { setupCommand: opts.setup } : {}),
    ...(opts.label ? { labels: opts.label } : {}),
    ...(opts.push === undefined ? {} : { pushBranches: opts.push }),
    ...(profile ? { profile } : {}),
    ...(opts.tools ? { tools: true } : {}),
  });

  ctx.out.result(project, () =>
    ctx.out.success(
      `imported ${repo} as project ${project.name}, cloned with ${account}`
    )
  );
};

/**
 * Lists the repositories a Git account reaches, or without one the accounts
 * projects can be imported from.
 *
 * @param {CommandContext} ctx - The command context
 * @param {string | undefined} account - The account
 * @returns {Promise<void>}
 */
const listRepos = async (ctx, account) => {
  const client = await ctx.client();

  if (!account) {
    const body = await client.get('/sources/git');

    ctx.out.result(body, data =>
      ctx.out.table(data.accounts, ACCOUNT_COLUMNS, {
        empty: 'no git accounts (see vespiary git accounts add)',
      })
    );

    return;
  }

  const query = new URLSearchParams();

  if (ctx.opts.after) {
    query.set('after', ctx.opts.after);
    if (ctx.opts.generation) {
      query.set('generation', ctx.opts.generation);
    }
  }
  if (ctx.opts.limit) {
    query.set('limit', String(ctx.opts.limit));
  }
  if (ctx.opts.search) {
    query.set('search', ctx.opts.search);
  }

  if (ctx.opts.refresh) {
    query.set('refresh', '1');
  }

  const body = await client.get(`/sources/git/${enc(account)}/repos?${query}`);

  ctx.out.result(body, data => {
    if (data.restarted) {
      ctx.out.warn(
        'Repository listing changed or cursor is missing. Restarted at the top.'
      );
    }
    ctx.out.table(data.repos, REPO_COLUMNS, { empty: 'no repositories' });
    if (data.generation && data.matched > data.repos.length) {
      ctx.out.line(`Generation ${data.generation}`);
    }
  });
};

/**
 * Lists a repository's branches, the default marked.
 *
 * @param {CommandContext} ctx - The command context
 * @param {string} account - The account
 * @param {string} repo - `owner/repo`, GitLab's id, or a URL
 * @returns {Promise<void>}
 */
const listBranches = async (ctx, account, repo) => {
  const client = await ctx.client();
  const body = await client.get(
    `/sources/git/${enc(account)}/branches?repo=${enc(repo)}`
  );

  ctx.out.result(body, data => {
    for (const branch of data.branches) {
      ctx.out.line(
        branch === data.defaultBranch ? `${branch} (default)` : branch
      );
    }
  });
};

/**
 * Registers `projects repos` and `projects branches`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} projects - The `projects` command
 * @returns {void}
 */
export const registerGitBrowseCommands = (io, projects) => {
  const repos = projects
    .command('repos')
    .argument('[account]', 'a git account; without one, the accounts')
    .option(
      '--generation <id>',
      'use the repository generation returned with the previous page'
    )
    .option('--after <path>', 'continue after this repository')
    .option('--limit <n>', 'maximum matches', intArg({ min: 1, max: 2000 }))
    .option('--search <words>', 'only repositories matching every word')
    .option('--refresh', 'ask the host again instead of the 10-minute cache')
    .description('list the repositories a git account can import');

  bind(io, clientOptions(repos), listRepos);

  const branches = projects
    .command('branches')
    .argument('<account>', 'a git account')
    .argument('<repo>', 'owner/repo, or the URL for SSH and generic accounts')
    .description("list a repository's branches");

  bind(io, clientOptions(branches), listBranches);
};
