import { INTEGRATION_GROUPS } from '#integrations/constants.mjs';
import { TERMS, termsFor } from '#web/lib/terms.mjs';

import { choice, enc, examples } from '../arguments.mjs';
import { KEPT_SECRET } from '../constants.mjs';
import { bind, clientOptions } from '../context.mjs';
import { CliExit } from '../prompts.mjs';
import { askTerms, termsClient, termsDetails } from '../terms.mjs';
import { registerIntegrationHandOffs } from './integrations-dispatch.mjs';

/** @import { Command } from 'commander' */
/** @import { Client, Column, CommandContext, Io } from '../types.d.ts' */

/**
 * The users of an integration, by kind and name.
 *
 * @param {any} row - The integration
 * @returns {string} `project site, profile bot`, or `-`
 */
const usersCell = row =>
  row.users
    .map(
      (/** @type {any} */ user) =>
        `${String(user.kind).replaceAll('-', ' ')} ${user.name}`
    )
    .join(', ') || '-';

/**
 * An integration as the CLI names it: by kind and name too, since names
 * repeat across kinds (`claude/default`, `codex/default`).
 *
 * @param {any} found - The integration
 * @returns {string} `<id> (<kind>/<name>)`
 */
const described = found => `${found.id} (${found.kind}/${found.name})`;

/** @type {Column[]} */
const INTEGRATION_COLUMNS = [
  { key: 'id', max: 40 },
  { key: 'kind' },
  { key: 'name', max: 30 },
  { key: 'status' },
  { key: 'usedBy', label: 'used by', get: usersCell, max: 40 },
  { key: 'detail', max: 70, format: 'said' },
];

/** @type {Column[]} */
const KIND_COLUMNS = [
  { key: 'kind' },
  { key: 'group' },
  { key: 'label' },
  { key: 'signIn', label: 'sign-in', format: 'yesNo' },
  { key: 'add', label: 'connect with' },
];

/**
 * Tests an integration and exits 1 when the test fails.
 *
 * @param {CommandContext} ctx - The command context
 * @param {string} id - The integration
 * @returns {Promise<void>}
 */
const testIntegration = async (ctx, id) => {
  const client = await ctx.client();
  const outcome = await client.post(`/integrations/${enc(id)}/test`, {});

  ctx.out.result(outcome, data => {
    const what = described(data.integration);

    if (data.ok) {
      ctx.out.success(`${what}: ${data.detail}`);
    } else {
      ctx.out.error(`${what}: ${data.detail}`);
    }
  });

  if (!outcome.ok) {
    throw new CliExit(1);
  }
};

/**
 * Removes an integration, detaching its users with `--force`.
 *
 * @param {CommandContext} ctx - The command context
 * @param {string} id - The integration
 * @returns {Promise<void>}
 */
const removeIntegration = async (ctx, id) => {
  const client = await ctx.client();
  const found = await client.get(`/integrations/${enc(id)}`);

  // WhatsApp has only a session, which goes with the channel.
  const kept =
    ['agent', 'chat'].includes(found.group) && found.kind !== 'whatsapp'
      ? ` ${KEPT_SECRET}`
      : '';

  await ctx.confirm(
    `Remove ${described(found)} and its credential${kept}${ctx.opts.force && found.usedBy > 0 ? `, detaching ${usersCell(found)}` : ''}?`
  );

  const removed = await client.delete(
    `/integrations/${enc(found.id)}${ctx.opts.force ? '?force=1' : ''}`
  );

  ctx.out.result(removed, data => {
    ctx.out.success(`removed ${data.id}`);

    for (const user of data.detached) {
      ctx.out.info(`detached ${user.kind} ${user.name}`);
    }
  });
};

/**
 * Registers `integrations ls`, `kinds` and `show`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} integrations - The `integrations` command
 * @returns {void}
 */
const registerReads = (io, integrations) => {
  const ls = integrations
    .command('ls')
    .alias('list')
    .option(
      '--group <group>',
      INTEGRATION_GROUPS.join('|'),
      choice(INTEGRATION_GROUPS, 'group')
    )
    .description(
      'connections on Integrations → Installed, their status and what uses them'
    );

  bind(io, clientOptions(ls), async ctx => {
    const client = await ctx.client();
    const query = ctx.opts.group ? `?group=${enc(ctx.opts.group)}` : '';
    const body = await client.get(`/integrations${query}`);

    ctx.out.result(body, data =>
      ctx.out.table(data.integrations, INTEGRATION_COLUMNS, {
        empty: 'no integrations: vespiary integrations kinds lists what to add',
      })
    );
  });

  const kinds = integrations
    .command('kinds')
    .description('every kind of integration and the command that adds one');

  bind(io, clientOptions(kinds), async ctx => {
    const client = await ctx.client();
    const body = await client.get('/integrations/kinds');

    ctx.out.result(body, data => ctx.out.table(data.kinds, KIND_COLUMNS));
  });

  const show = integrations
    .command('show')
    .argument(
      '<id>',
      '<group>:<id>, <group>:<name> or <group>:<kind>/<name>, such as git:work'
    )
    .description('show one integration (never its credential)');

  bind(io, clientOptions(show), async (ctx, id) => {
    const client = await ctx.client();
    const found = await client.get(`/integrations/${enc(id)}`);

    ctx.out.result(found);
  });
};

/**
 * Registers `integrations test` and `rm`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} integrations - The `integrations` command
 * @returns {void}
 */
const registerChecks = (io, integrations) => {
  const accept = integrations
    .command('accept')
    .argument('<id>', 'integration id or name')
    .option('--accept-terms', 'acknowledge the current service terms')
    .description('review terms for an existing integration');
  bind(io, clientOptions(accept), async (ctx, id) => {
    const client = await ctx.client();
    const item = await termsTarget(client, id);
    const receipt = await askTerms(ctx, item.kind);
    const result = await client.post(
      `/integrations/${enc(item.id)}/terms`,
      receipt
    );
    ctx.out.result(result);
  });
  const test = integrations
    .command('test')
    .argument('<id>', '<group>:<id>, <name> or <kind>/<name>')
    .description(
      "run the integration's own test: the provider's check, the git host, an SFTP or Samba listing, the GitHub permissions, a chat message"
    );

  bind(io, clientOptions(test), testIntegration);

  const rm = integrations
    .command('rm')
    .alias('remove')
    .argument('<id>', '<group>:<id>, <name> or <kind>/<name>')
    .option(
      '--force',
      'detach what uses it first (projects, profiles, pinned orchestrators)'
    )
    .description(
      'remove an integration and its credential, refused while used'
    );

  bind(io, clientOptions(rm, { yes: true }), removeIntegration);
};

/**
 * Registers `vespiary integrations`: one view of every connection to
 * something outside, over the groups that own them.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} program - The root command
 * @returns {void}
 */
export const registerIntegrationCommands = (io, program) => {
  const terms = program
    .command('terms')
    .argument('[kind]', 'integration kind, or all if omitted')
    .description(
      'show the service terms and versions acknowledged by --accept-terms'
    );
  bind(io, clientOptions(terms), async (ctx, kind) => {
    const policies = kind ? { [kind]: termsFor(kind) } : TERMS;
    const client = await termsClient(ctx);
    /** @type {Record<string,ReturnType<typeof termsFor> & {challengeId?:string,expiresAt?:number}>} */
    const result = {};
    for (const [id, policy] of Object.entries(policies)) {
      result[id] = policy;
      if (client) {
        const challenge = await client.post('/integrations/terms/challenge', {
          kind: id,
        });
        result[id] = { ...policy, ...challenge };
      }
    }
    ctx.out.result(result, () => {
      for (const [id, policy] of Object.entries(result)) {
        ctx.out.line(`${id} ${termsDetails(policy)}`);
        if (policy.challengeId && policy.expiresAt) {
          ctx.out.line(
            `Challenge ${policy.challengeId} expires ${new Date(policy.expiresAt).toISOString()}`
          );
        }
      }
    });
  });
  const integrations = program
    .command('integrations')
    .description(
      'provider accounts, git hosts, file remotes, GitHub Actions runners and chat channels in one place'
    );

  examples(integrations, [
    'vespiary integrations ls --group git',
    'vespiary integrations add github work --secret -',
    'vespiary integrations test git:work',
    'vespiary integrations rm git:work --force',
  ]);
  registerReads(io, integrations);
  registerChecks(io, integrations);
  registerIntegrationHandOffs(io, integrations, program);
};

/** @param {Client} client - Local daemon
 * @param {string} id - Integration or runner reference
 * @returns {Promise<{ id: string; kind: string }>} The reference and policy kind used for the terms review.
 */
const termsTarget = async (client, id) => {
  if (id.startsWith('runner:')) {
    const pool = await client.get(`/runners/${enc(id.slice(7))}`);
    return {
      id: `runner:${pool.id}`,
      kind: pool.kind === 'github' ? 'github-actions' : pool.kind,
    };
  }
  return client.get(`/integrations/${enc(id)}`);
};
