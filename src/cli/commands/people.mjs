import { InvalidArgumentError } from 'commander';

import { roleWords } from '#access/sensitive.mjs';
import { PLATFORMS } from '#config/constants.mjs';
import { invalid } from '#core/errors.mjs';
import {
  CHAT_KINDS,
  PERSON_ACTIONS,
  PERSON_ROLES,
} from '#services/constants.mjs';
import {
  describeRights,
  effectivePermissions,
} from '#services/permissions.mjs';

import { choice, enc, list } from '../arguments.mjs';
import { bind, clientOptions } from '../context.mjs';
import { parseBoolean } from '../values.mjs';
import { registerAccessCommands } from './people-access.mjs';
import {
  PERSON_NAME,
  registerIdentityCommands,
  warnWithoutChannel,
} from './people-identities.mjs';

/** @import { Command } from 'commander' */
/** @import { Column, CommandContext, Io } from '../types.d.ts' */

/**
 * Parses `whatsapp:+4915...` into a platform and id (a commander argParser
 * for a repeated option).
 *
 * @param {string} value - The identity
 * @param {[string, string][] | undefined} previous - The identities so far
 * @returns {[string, string][]} The identities with this one
 */
const identityArg = (value, previous) => {
  const colon = value.indexOf(':');
  const platform = value.slice(0, colon);
  const known = /** @type {readonly string[]} */ (PLATFORMS).includes(platform);

  if (colon === -1 || !known) {
    throw new InvalidArgumentError(
      `expected <platform>:<id> with platform ${PLATFORMS.join('|')}`
    );
  }

  return [...(previous ?? []), [platform, value.slice(colon + 1)]];
};

/**
 * Checks that every role is a person role.
 *
 * @param {string[]} roles - The roles
 * @returns {string[]} The same roles
 */
const checkRoles = roles => {
  for (const role of roles) {
    choice(PERSON_ROLES, 'role')(role);
  }

  return roles;
};

/**
 * A person's chat identities as `platform:id` words.
 *
 * @param {any} row - The person
 * @returns {string} The identities, space-separated
 */
const identitiesCell = row =>
  Object.entries(row.identities)
    .flatMap(([platform, ids]) =>
      /** @type {string[]} */ (ids).map(id => `${platform}:${id}`)
    )
    .join(' ');

/**
 * What a person may do, in words.
 *
 * @param {any} row - The person
 * @returns {string} Their permissions, `(own)` when set for them
 */
const permissionsCell = row =>
  `${describeRights(row)}${effectivePermissions(row).custom ? ' (own)' : ''}`;

/** @type {Column[]} */
const PEOPLE_COLUMNS = [
  { key: 'name' },
  { key: 'aliases' },
  { key: 'roles' },
  { key: 'may', get: permissionsCell },
  { key: 'identities', get: identitiesCell },
  { key: 'id' },
];

/**
 * The person patch `people set <name> <key> <value>` sends.
 *
 * @param {string} key - name, roles, aliases or description
 * @param {string} raw - The value argument
 * @returns {Record<string, unknown>} The person patch
 */
const personPatch = (key, raw) => {
  if (key === 'name') {
    return { name: raw };
  }

  if (key === 'roles') {
    return { roles: checkRoles(list(raw, [])) };
  }

  if (key === 'aliases') {
    return { aliases: raw === '-' ? [] : list(raw, []) };
  }

  if (key === 'description') {
    return { description: raw === '-' ? '' : raw };
  }

  // Accepted for older scripts, has no effect.
  if (key === 'preferDm' || key === 'prefer-dm') {
    return { preferDm: parseBoolean(raw) };
  }

  throw invalid('key must be name, roles, aliases or description');
};

/**
 * Checks each word against a fixed set.
 *
 * @param {readonly string[]} choices - The accepted words
 * @param {string} what - What they are, for the error
 * @param {string[]} values - The words given
 * @returns {string[]} The same words
 */
const checkAll = (choices, what, values) => {
  for (const value of values) {
    choice(choices, what)(value);
  }

  return values;
};

/**
 * A scope list, or null for everywhere.
 *
 * @param {string[] | undefined} value - The list given
 * @returns {string[] | null} The scope
 */
const scope = value => (!value || value.includes('all') ? null : value);

/**
 * The permissions `people allow` and `people add --allow` send: actions, and
 * scopes where `all` (or no option) means everywhere.
 *
 * @param {string[]} actions - The actions, or `none`
 * @param {Record<string, any>} opts - `projects`, `chats` and `channels`
 * @returns {Record<string, unknown>} The permissions
 */
const permissionsFrom = (actions, opts) => ({
  actions: actions.includes('none')
    ? []
    : checkAll(PERSON_ACTIONS, 'permission', actions),
  projects: scope(opts.projects),
  chats: checkAll(CHAT_KINDS, 'chat', opts.chats ?? [...CHAT_KINDS]),
  channels: scope(opts.channels),
});

/**
 * Adds the scope options of `people allow` and `people add`.
 *
 * @param {Command} command - The command
 * @returns {Command} The same command
 */
const scopeOptions = command =>
  command
    .option(
      '--projects <names>',
      'only these projects (comma-separated; default all)',
      list
    )
    .option(
      '--chats <kinds>',
      `only these chats: ${CHAT_KINDS.join(',')} (default both)`,
      list
    )
    .option(
      '--channels <ids>',
      'only these messaging channels (comma-separated; default all)',
      list
    );

/**
 * Adds a person with roles and chat identities.
 *
 * @param {CommandContext} ctx - The command context
 * @param {string} name - The person's name
 * @returns {Promise<void>}
 */
const addPerson = async (ctx, name) => {
  /** @type {Record<string, string[]>} */
  const identities = {};

  for (const [platform, id] of ctx.opts.identity ?? []) {
    (identities[platform] ??= []).push(id);
  }

  const client = await ctx.client();
  const person = await client.post('/people', {
    name,
    roles: checkRoles(ctx.opts.role),
    aliases: ctx.opts.alias ?? [],
    description: ctx.opts.description ?? '',
    permissions: ctx.opts.allow
      ? permissionsFrom(ctx.opts.allow, ctx.opts)
      : null,
    identities,
    preferDm: Boolean(ctx.opts.preferDm),
  });

  ctx.out.result(person, () =>
    ctx.out.success(`added ${person.name} (${person.roles.join(', ')})`)
  );
  await warnWithoutChannel(ctx, ctx.opts.identity ?? []);
};

/**
 * Registers `people add`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} people - The `people` command
 * @returns {void}
 */
const registerAdd = (io, people) => {
  const add = people
    .command('add')
    .argument('<name>', PERSON_NAME)
    .requiredOption(
      '--role <roles>',
      `${PERSON_ROLES.join('|')} (comma-separated or repeated)`,
      list
    )
    .option(
      '--identity <platform:id>',
      'chat identity, e.g. telegram:123456 (repeatable)',
      identityArg
    )
    .option('--prefer-dm', 'accepted for older scripts, has no effect')
    .option(
      '--alias <names>',
      'other names chat and the orchestrator know them by (comma-separated or repeated)',
      list
    )
    .option(
      '--description <text>',
      'who they are and what they may ask for; the orchestrator reads it'
    )
    .option(
      '--allow <actions>',
      `their own permissions instead of the roles': ${PERSON_ACTIONS.join(',')} or none`,
      list
    )
    .description('add a person');

  bind(io, clientOptions(scopeOptions(add)), addPerson);
};

/**
 * Registers `people ls`, `show`, `add` and `set`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} people - The `people` command
 * @returns {void}
 */
const registerPeople = (io, people) => {
  const ls = people.command('ls').alias('list').description('list people');

  bind(io, clientOptions(ls), async ctx => {
    const client = await ctx.client();
    const body = await client.get('/people');

    ctx.out.result(body, data =>
      ctx.out.table(data.people, PEOPLE_COLUMNS, { empty: 'no people' })
    );
  });

  const show = people
    .command('show')
    .argument('<name>', PERSON_NAME)
    .description('show a person');

  bind(io, clientOptions(show), async (ctx, name) => {
    const client = await ctx.client();
    const person = await client.get(`/people/${enc(name)}`);

    ctx.out.result(person);
  });

  registerAdd(io, people);

  const set = people
    .command('set')
    .argument('<name>', PERSON_NAME)
    .argument('<key>', 'name|roles|aliases|description')
    .argument(
      '<value>',
      'the new name, roles a,b, aliases a,b or description text (- clears)'
    )
    .description("change a person's name, roles, aliases or description");

  bind(io, clientOptions(set), async (ctx, name, key, raw) => {
    const patch = personPatch(key, raw);
    const client = await ctx.client();
    const person = await client.patch(`/people/${enc(name)}`, patch);

    ctx.out.result(person, () =>
      ctx.out.success(
        // Roles are for every project, whatever the person's groups were for.
        patch.roles
          ? `${person.name} is ${roleWords(person.roles)} and may ${permissionsCell(person)}`
          : `${person.name} updated`
      )
    );
  });
};

/**
 * Registers `people allow`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} people - The `people` command
 * @returns {void}
 */
const registerAllow = (io, people) => {
  const allow = people
    .command('allow')
    .argument('<name>', PERSON_NAME)
    .argument(
      '<actions>',
      `${PERSON_ACTIONS.join(',')}, none, or default for what the roles give`
    )
    .description(
      'set what a person may do from chat, in which projects and chats'
    );

  bind(io, clientOptions(scopeOptions(allow)), async (ctx, name, raw) => {
    const actions = list(raw, []);
    const permissions = actions.includes('default')
      ? null
      : permissionsFrom(actions, ctx.opts);
    const client = await ctx.client();
    const person = await client.patch(`/people/${enc(name)}`, {
      permissions,
    });

    ctx.out.result(person, () =>
      ctx.out.success(`${person.name} may ${permissionsCell(person)}`)
    );
  });
};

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
 * Registers `people roles` and `people groups`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} people - The `people` command
 * @returns {void}
 */
const registerGroups = (io, people) => {
  const roles = people
    .command('roles')
    .description('list the roles a person may have, and what each allows');

  bind(io, clientOptions(roles), async ctx => {
    const client = await ctx.client();
    const body = await client.get('/groups');

    ctx.out.result(body, data =>
      ctx.out.table(data.groups, ROLE_COLUMNS, { empty: 'no roles' })
    );
  });

  const groups = people
    .command('groups')
    .argument('<name>', PERSON_NAME)
    .argument(
      '<roles>',
      'role ids from `people roles` (comma-separated), or none'
    )
    .option('--project <name>', 'in this project only (default every project)')
    .description("set a person's roles, everywhere or in one project");

  bind(io, clientOptions(groups), async (ctx, name, raw) => {
    const words = list(raw, []);
    const client = await ctx.client();
    const changed = await client.put(`/people/${enc(name)}/groups`, {
      project: ctx.opts.project ?? null,
      groups: words.includes('none') ? [] : words,
    });

    ctx.out.result(changed, () => {
      const held = changed.groups.map(
        (/** @type {any} */ group) =>
          `${group.name ?? 'own permissions'}${ctx.opts.project && group.everywhere ? ' (every project)' : ''}`
      );
      const where = ctx.opts.project
        ? `in ${ctx.opts.project}`
        : 'in every project';

      ctx.out.success(
        `${changed.name} ${where}: ${held.join(', ') || 'no role'}`
      );
    });
  });
};

/**
 * Registers `vespiary people`: humans, their roles and chat identities.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} program - The root command
 * @returns {void}
 */
export const registerPeopleCommands = (io, program) => {
  const people = program
    .command('people')
    .description(
      'humans: roles, aliases, descriptions, permissions, chat identities and dashboard passkeys'
    );

  registerPeople(io, people);
  registerGroups(io, people);
  registerAllow(io, people);
  registerIdentityCommands(io, people);
  registerAccessCommands(io, people);

  const rm = people
    .command('rm')
    .alias('remove')
    .argument('<name>', PERSON_NAME)
    .description(
      'remove a person, with their passkeys, invites, Git accounts and API tokens'
    );

  bind(io, clientOptions(rm, { yes: true }), async (ctx, name) => {
    const client = await ctx.client();
    const current = await client.get(`/people/${enc(name)}`);
    await ctx.confirm(
      `Remove ${current.name} (${current.id})? Their dashboard passkeys, open invites, the Git accounts they connected and API tokens go too.`
    );

    await client.delete(`/people/${enc(current.id)}`);
    ctx.out.result({ name, deleted: true }, () =>
      ctx.out.success(`removed ${name}`)
    );
  });
};
