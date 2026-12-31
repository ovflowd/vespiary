import { invalid } from '#core/errors.mjs';
import { PERSON_ACTIONS } from '#services/constants.mjs';

import { choice, enc, list } from '../arguments.mjs';
import { bind, clientOptions } from '../context.mjs';

/** @import { Command } from 'commander' */
/** @import { Column, CommandContext, Io } from '../types.d.ts' */

/** @type {Column[]} */
const ROLE_COLUMNS = [
  { key: 'name' },
  { key: 'id' },
  {
    key: 'may',
    /**
     * @param {any} row - A group of `GET /groups`
     * @returns {string} The cell
     */
    get: row => row.permissions.join(', ') || 'only read',
  },
];

/**
 * Lists the same groups for both `people roles` and `groups ls`.
 * @param {CommandContext} ctx - The invocation
 */
export const listGroups = async ctx => {
  const client = await ctx.client();
  const body = await client.get('/groups');
  ctx.out.result(body, data =>
    ctx.out.table(data.groups, ROLE_COLUMNS, { empty: 'no roles' })
  );
};

/**
 * Parses the permissions a custom group can hold.
 * @param {string} raw - Comma-separated permissions or none
 * @returns {string[]} The permissions
 */
const groupPermissions = raw => {
  if (raw === 'none') {
    return [];
  }
  const actions = list(raw, []);
  if (!actions.length) {
    throw invalid('give permissions or none');
  }
  return actions.map(choice(PERSON_ACTIONS, 'permission'));
};

/**
 * Creates an empty group, a named set of permissions or a built-in copy.
 * @param {CommandContext} ctx - The invocation
 * @param {string} name - New group name
 */
const addGroup = async (ctx, name) => {
  const { from, permissions = [] } = ctx.opts;
  const client = await ctx.client();
  let actions = permissions;
  if (from !== undefined) {
    if (ctx.opts.permissions) {
      throw invalid('choose --from or --permissions');
    }
    const body = await client.get('/groups');
    const source = body.groups.find(
      (/** @type {any} */ item) => item.builtIn && item.id === from
    );
    if (!source) {
      throw invalid('give a built-in group id from `groups ls`');
    }
    actions = PERSON_ACTIONS.filter(action =>
      source.permissions.includes(action)
    );
  }
  const group = await client.post('/groups', { name, permissions: actions });
  ctx.out.result(group, () => ctx.out.table([group], ROLE_COLUMNS));
};

/**
 * Manages group definitions through the owner-guarded group routes.
 * @param {Io} io - The process streams and environment
 * @param {Command} program - The root command
 */
export const registerGroupCommands = (io, program) => {
  const groups = program
    .command('groups')
    .description('list groups and manage your own as an owner');
  const ls = groups
    .command('ls', { isDefault: true })
    .description('list groups, their ids and permissions');
  bind(io, clientOptions(ls), listGroups);

  const allowed = `comma-separated permissions (${PERSON_ACTIONS.join(', ')}) or none`;
  const add = groups
    .command('add')
    .argument('<name>', 'name for the new group')
    .option('--permissions <list>', allowed, groupPermissions)
    .option(
      '--from <id>',
      'copy only the permissions a custom group can hold from a built-in group'
    )
    .description('create a group (read only by default)');
  bind(io, clientOptions(add), addGroup);

  const set = groups
    .command('set')
    .argument('<id>', 'custom group id from groups ls')
    .option('--name <name>', 'new group name')
    .option('--permissions <list>', allowed, groupPermissions)
    .description('rename a custom group or replace its permissions');
  bind(io, clientOptions(set), async (ctx, id) => {
    const { name, permissions } = ctx.opts;
    if (name === undefined && !permissions) {
      throw invalid('give --name or --permissions');
    }
    const client = await ctx.client();
    const group = await client.patch(`/groups/${enc(id)}`, {
      name,
      permissions,
    });
    ctx.out.result(group, () => ctx.out.table([group], ROLE_COLUMNS));
  });

  const rm = groups
    .command('rm')
    .argument('<id>', 'custom group id from groups ls')
    .description('delete an empty custom group');
  bind(io, clientOptions(rm, { yes: true }), async (ctx, id) => {
    const client = await ctx.client();
    await ctx.confirm(`Delete group ${id}?`);
    await client.delete(`/groups/${enc(id)}`);
    ctx.out.result({ id, deleted: true }, () =>
      ctx.out.success(`removed ${id}`)
    );
  });
};
