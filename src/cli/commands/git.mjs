import { Option } from 'commander';

import { invalid, notFound } from '#core/errors.mjs';

import { enc } from '../arguments.mjs';
import { bind, clientOptions } from '../context.mjs';
import { readSecret } from '../input.mjs';
import { askTerms } from '../terms.mjs';
import {
  ACCOUNT_COLUMNS,
  registerGitAccountCommands,
} from './git-accounts.mjs';
import { registerGitHostCommands } from './git-hosts.mjs';
import {
  profileOption,
  PROFILE_COLUMNS,
  registerGitProfileCommands,
} from './git-profiles.mjs';

/** @import { Command } from 'commander' */
/** @import { Column, CommandContext, Io } from '../types.d.ts' */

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
 * Flag legacy mappings that requested credentials for jobs.
 * @param {any} row - The project row
 * @returns {string} The cell
 */
const toolsCell = row => {
  if (!row.tools) {
    return '';
  }

  return 'gh/glab off';
};

/**
 * The account a project's GitHub Projects are read with, when one was chosen.
 *
 * @param {any} row - The project row
 * @returns {string} The cell
 */
const projectsCell = row => row.projectsAccountId ?? '';

/** @type {Column[]} */
const PROJECT_COLUMNS = [
  { key: 'project' },
  { key: 'repo', get: repoCell },
  { key: 'account', get: accountCell },
  { key: 'profile', get: profileCell },
  { key: 'github-projects', get: projectsCell },
  { key: 'tools', get: toolsCell },
];

/**
 * Where a project's own token would go.
 *
 * @param {CommandContext} ctx - The command context
 * @param {string} ref - The project's id or name
 * @param {string} use - `git` or `github-projects`
 * @returns {Promise<{ host: string, kind: string }>} The host and the terms it
 * is connected under
 */
const tokenTargetOf = async (ctx, ref, use) => {
  const client = await ctx.client();
  const { projects } = await client.get('/git/mappings');
  const row = projects.find(
    (/** @type {any} */ item) => item.projectId === ref || item.project === ref
  );
  if (!row) {
    throw notFound(`project ${ref} not found`);
  }
  const target = row.tokenTargets[use];
  if (!target) {
    throw invalid(
      `Vespiary cannot tell which host a token for ${row.project} would be for: it needs a git repository, and for a server of your own a Git account on that host first`
    );
  }

  return target;
};

/**
 * Stores, tests or removes a project's own token.
 *
 * @param {CommandContext} ctx - The command context
 * @param {string} project - The project's id or name
 * @returns {Promise<void>}
 */
const projectToken = async (ctx, project) => {
  const { opts } = ctx;
  const use = opts.githubProjects ? 'github-projects' : 'git';
  const path = `/git/mappings/${enc(project)}/tokens/${use}`;
  const client = await ctx.client();
  if (opts.test) {
    const check = await client.post(`${path}/test`);
    ctx.out.result(check, data => {
      ctx.out.line(`${data.status}: ${data.detail}`);
    });

    return;
  }
  if (opts.remove) {
    await client.delete(path);
    ctx.out.result({ project, use, deleted: true }, () =>
      ctx.out.success(`removed the token of ${project}`)
    );

    return;
  }

  const target = await tokenTargetOf(ctx, project, use);
  const secret = await readSecret({
    io: ctx.io,
    out: ctx.out,
    flag: '--secret',
    value: opts.secret ?? true,
    label: `Token for ${target.host}`,
  });
  const receipt = await askTerms(ctx, target.kind);
  const account = await client.put(path, { ...receipt, secret });
  ctx.out.result(account, data => {
    ctx.out.success(`stored a token on ${data.host} for ${project} only`);
    ctx.out.line(
      `${data.lastCheck?.status ?? 'unchecked'}: ${data.lastCheck?.detail ?? ''}`
    );
  });
};

/**
 * Registers `git map token` and `git map projects-account`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} map - The `git map` command
 * @returns {void}
 */
const registerProjectAccounts = (io, map) => {
  const token = map
    .command('token')
    .argument('<project>', 'project id or name')
    .option(
      '--secret <value>',
      'the token: - (stdin or prompt, default), @file or env:NAME'
    )
    .option('--github-projects', 'a token for its GitHub Projects only')
    .addOption(
      new Option('--test', 'test the stored token again').conflicts('remove')
    )
    .option('--remove', "remove the project's token")
    .option('--accept-terms', 'accept service terms and usage policies')
    .description('store a token for one project only');
  bind(io, clientOptions(token), projectToken);

  const chosen = map
    .command('projects-account')
    .argument('<project>', 'project id or name')
    .argument('[account]', "account id or label (none: the project's account)")
    .description("set the account a project's GitHub Projects are read with");
  bind(io, clientOptions(chosen), async (ctx, project, account) => {
    const client = await ctx.client();
    const saved = await client.put(
      `/git/mappings/${enc(project)}/projects-account`,
      { account: account ?? null }
    );
    ctx.out.result(saved, data => {
      ctx.out.success(`saved for ${project}`);
      if (data.projectsNote) {
        ctx.out.warn(data.projectsNote);
      }
    });
  });
};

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
      'legacy mapping flag, jobs receive no gh or glab credentials'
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

  registerProjectAccounts(io, map);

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
  registerGitHostCommands(io, git);
};
