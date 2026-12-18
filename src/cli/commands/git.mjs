import { enc } from '../arguments.mjs';
import { bind, clientOptions } from '../context.mjs';
import {
  ACCOUNT_COLUMNS,
  registerGitAccountCommands,
} from './git-accounts.mjs';
import {
  profileOption,
  PROFILE_COLUMNS,
  registerGitProfileCommands,
} from './git-profiles.mjs';

/** @import { Command } from 'commander' */
/** @import { Column, Io } from '../types.d.ts' */

/**
 * A project's repository.
 *
 * @param {any} row - The project row
 * @returns {string} `host/owner/repo`, or `-`
 */
const repoCell = row => (row.repo ? `${row.repo.host}/${row.repo.path}` : '-');

/**
 * A project's account, and why it applies.
 *
 * @param {any} row - The project row
 * @returns {string} The cell
 */
const accountCell = row =>
  row.accountId ? `${row.accountId} (${row.accountFrom})` : '-';

/**
 * A project's profile, and why it applies.
 *
 * @param {any} row - The project row
 * @returns {string} The cell
 */
const profileCell = row =>
  row.profileId ? `${row.profileId} (${row.profileFrom})` : '-';

/**
 * What gh or glab jobs get when the project asks for them: the CLI its
 * account mints a token for, or `gh/glab off` when it mints none, as the
 * dashboard shows it.
 *
 * @param {any} row - The project row
 * @returns {string} The cell
 */
const toolsCell = row => {
  if (!row.tools) {
    return '';
  }

  return row.jobTools?.cli ?? 'gh/glab off';
};

/** @type {Column[]} */
const PROJECT_COLUMNS = [
  { key: 'project' },
  { key: 'repo', get: repoCell },
  { key: 'account', get: accountCell },
  { key: 'profile', get: profileCell },
  { key: 'tools', get: toolsCell },
];

/**
 * Registers `git map`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} git - The `git` command
 * @returns {void}
 */
const registerMap = (io, git) => {
  const map = git
    .command('map')
    .description('which account and profile each project uses');
  const ls = map
    .command('ls')
    .alias('list')
    .description('what each project uses, and why');
  bind(io, clientOptions(ls), async ctx => {
    const client = await ctx.client();
    const body = await client.get('/git/mappings');
    ctx.out.result(body, data =>
      ctx.out.table(data.projects, PROJECT_COLUMNS, { empty: 'no projects' })
    );
  });

  const set = map
    .command('set')
    .argument('<project>', 'project id or name')
    .option('--account <account>', 'the account to clone and push with')
    .option('--profile <profile>', 'the profile to commit as')
    .option(
      '--tools',
      'give read-write jobs gh (GitHub App account) or glab (GitLab token that can create project access tokens), with a short-lived token for this repository'
    )
    .description(
      "set a project's account and profile (unset ones fall back to the defaults)"
    );
  bind(io, clientOptions(set), async (ctx, project) => {
    const { opts } = ctx;
    const client = await ctx.client();
    const profile = await profileOption(client, opts.profile);
    const mapping = await client.put(`/git/mappings/${enc(project)}`, {
      account: opts.account ?? null,
      profile,
      tools: Boolean(opts.tools),
    });
    ctx.out.result(mapping, () => ctx.out.success(`mapped ${project}`));
  });

  const rm = map
    .command('rm')
    .alias('remove')
    .argument('<project>', 'project id or name')
    .description("remove a project's mapping: the defaults apply");
  bind(io, clientOptions(rm), async (ctx, project) => {
    const client = await ctx.client();
    const current = await client.get(`/projects/${enc(project)}`);
    await client.delete(`/git/mappings/${enc(current.id)}`);
    ctx.out.result({ project, deleted: true }, () =>
      ctx.out.success(`unmapped ${project}`)
    );
  });
};

/**
 * Registers `git show` (the default) and `git doctor`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} git - The `git` command
 * @returns {void}
 */
const registerOverview = (io, git) => {
  const show = git
    .command('show', { isDefault: true })
    .description('accounts, profiles and what each project uses');
  bind(io, clientOptions(show), async ctx => {
    const client = await ctx.client();
    const body = await client.get('/git');
    ctx.out.result(body, data => {
      ctx.out.line('Accounts');
      ctx.out.table(data.accounts, ACCOUNT_COLUMNS, { empty: 'none' });
      ctx.out.line();
      ctx.out.line('Profiles');
      ctx.out.table(data.profiles, PROFILE_COLUMNS, { empty: 'none' });
      ctx.out.line();
      ctx.out.line('Projects');
      ctx.out.table(data.projects, PROJECT_COLUMNS, { empty: 'none' });
    });
  });

  const doctor = git
    .command('doctor')
    .description('identity, signing key and token checks, from the last tests');
  bind(io, clientOptions(doctor), async ctx => {
    const client = await ctx.client();
    const body = await client.get('/git/doctor');
    ctx.out.result(body, data => {
      for (const check of data.checks) {
        ctx.out.line(
          `${check.status.padEnd(4)} ${check.label}: ${check.detail}`
        );
      }
    });
  });
};

/**
 * Registers `vespiary git`: accounts, commit profiles and which project uses
 * which.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} program - The root command
 * @returns {void}
 */
export const registerGitCommands = (io, program) => {
  const git = program
    .command('git')
    .description('git accounts, commit profiles and which project uses which');
  registerOverview(io, git);
  registerGitAccountCommands(io, git);
  registerGitProfileCommands(io, git);
  registerMap(io, git);
};
