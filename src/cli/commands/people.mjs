import { InvalidArgumentError } from 'commander';

import { PLATFORMS } from '#config/constants.mjs';
import { invalid } from '#core/errors.mjs';
import { PERSON_ROLES } from '#services/constants.mjs';

import { choice, enc, list } from '../arguments.mjs';
import { bind, clientOptions } from '../context.mjs';
import { parseBoolean } from '../values.mjs';
import { PERSON_NAME, registerIdentityCommands } from './people-identities.mjs';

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

/** @type {Column[]} */
const PEOPLE_COLUMNS = [
  { key: 'name' },
  { key: 'roles' },
  { key: 'identities', get: identitiesCell },
  { key: 'preferDm', label: 'dm', format: 'yesNo' },
  { key: 'id' },
];

/**
 * The person patch `people set <name> <key> <value>` sends.
 *
 * @param {string} key - name, roles or preferDm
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

  if (key === 'preferDm' || key === 'prefer-dm') {
    return { preferDm: parseBoolean(raw) };
  }

  throw invalid('key must be name, roles or preferDm');
};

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
    identities,
    preferDm: Boolean(ctx.opts.preferDm),
  });

  ctx.out.result(person, () =>
    ctx.out.success(`added ${person.name} (${person.roles.join(', ')})`)
  );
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
    .option('--prefer-dm', 'send questions as direct messages')
    .description('add a person');

  bind(io, clientOptions(add), addPerson);

  const set = people
    .command('set')
    .argument('<name>', PERSON_NAME)
    .argument('<key>', 'name|roles|preferDm')
    .argument('<value>', 'the new name, roles a,b or on/off')
    .description(
      "change a person's name, roles (a,b) or DM preference (on/off)"
    );

  bind(io, clientOptions(set), async (ctx, name, key, raw) => {
    const patch = personPatch(key, raw);
    const client = await ctx.client();
    const person = await client.patch(`/people/${enc(name)}`, patch);

    ctx.out.result(person, () => ctx.out.success(`${person.name} updated`));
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
    .description('humans, their roles and chat identities');

  registerPeople(io, people);
  registerIdentityCommands(io, people);

  const rm = people
    .command('rm')
    .alias('remove')
    .argument('<name>', PERSON_NAME)
    .description('remove a person');

  bind(io, clientOptions(rm, { yes: true }), async (ctx, name) => {
    await ctx.confirm(`Remove ${name}?`);

    const client = await ctx.client();

    await client.delete(`/people/${enc(name)}`);
    ctx.out.result({ name, deleted: true }, () =>
      ctx.out.success(`removed ${name}`)
    );
  });
};
