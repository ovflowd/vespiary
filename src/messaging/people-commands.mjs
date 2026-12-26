import { refuseElsewhere } from '#access/sensitive.mjs';
import { personAction } from '#api/sensitive-words.mjs';
import { cutText } from '#core/text.mjs';
import { CHAT_KINDS, PERSON_ACTIONS } from '#services/constants.mjs';
import { describeRights } from '#services/permissions.mjs';

import { auditCommand } from './command-audit.mjs';
import { CommandError } from './command-errors.mjs';
import { platformLabel } from './model.mjs';

/**
 * @import {
 *   ChatKind,
 *   Person,
 *   PersonAction,
 *   PersonPermissions,
 * } from '#services/types.d.ts'
 */
/** @import { PersonCheck } from '#services/people.mjs' */
/** @import { CommandContext, CommandSpec } from './types.d.ts' */

const OWNER_ONLY = /** @type {const} */ (['owner']);
const DESCRIPTION_SHOWN = 300;
const ALLOW_USAGE =
  '/allow <name> <ask,request,approve,queue|none|default> [projects=a,b] [chats=dm,group] [channels=x]';

/**
 * One person as a chat list line: name, aliases, roles and what they may do.
 *
 * @param {Person} person - The person
 * @returns {string} The line
 */
const personLine = person => {
  const aliases = person.aliases.length
    ? ` (aka ${person.aliases.join(', ')})`
    : '';

  return `- **${person.name}**${aliases}: ${person.roles.join(', ')}; may ${describeRights(person)}`;
};

/**
 * Reads a person named in a command, or explains the usage.
 *
 * @param {CommandContext} ctx - Who runs it
 * @param {string | undefined} name - The name or alias typed
 * @param {string} usage - The command's usage line
 * @returns {Promise<Person>} The person
 */
const personArg = async (ctx, name, usage) => {
  if (!name) {
    throw new CommandError(`Usage: \`${usage}\``);
  }

  return ctx.services.people.get(name);
};

/**
 * Splits `a,b` into its words, lower case.
 *
 * @param {string} value - The list as typed
 * @returns {string[]} The words
 */
const words = value =>
  value
    .split(',')
    .map(word => word.trim().toLowerCase())
    .filter(Boolean);

/**
 * Reads `/allow` arguments into permissions: actions, then optional
 * `projects=a,b`, `chats=dm,group` and `channels=x,y`. `none` keeps the
 * projects: they still say what the dashboard shows, and taking every action
 * away must not open the others.
 *
 * @param {string[]} args - The arguments after the name
 * @param {Person} person - Who gets them
 * @returns {PersonPermissions} The permissions
 */
const parsePermissions = (args, person) => {
  const [actions = '', ...options] = args;
  /** @type {PersonPermissions} */
  const permissions = {
    actions: [],
    projects:
      actions === 'none' ? (person.permissions?.projects ?? null) : null,
    chats: [...CHAT_KINDS],
    channels: null,
  };

  for (const action of actions === 'none' ? [] : words(actions)) {
    if (!PERSON_ACTIONS.includes(/** @type {PersonAction} */ (action))) {
      throw new CommandError(
        `Unknown permission \`${action}\`: use ${PERSON_ACTIONS.join(', ')} or none.`
      );
    }

    permissions.actions.push(/** @type {PersonAction} */ (action));
  }

  for (const option of options) {
    const [key, value = ''] = option.split('=', 2);

    if (key === 'projects' || key === 'channels') {
      permissions[key] = value === 'all' ? null : value.split(',');
    } else if (key === 'chats') {
      permissions.chats = /** @type {ChatKind[]} */ (words(value));
    } else {
      throw new CommandError(
        `Unknown option \`${option}\`: use projects=, chats= or channels=.`
      );
    }
  }

  return permissions;
};

/**
 * The check inside a change of a person from chat: it may take something
 * away, and sends whoever wants to give more to the dashboard.
 *
 * @param {CommandContext} ctx - Who runs it
 * @returns {PersonCheck} The check
 */
const refuseMore = ctx => async (before, after, changes) => {
  const action = personAction(before, after, changes);

  if (action) {
    await refuseElsewhere(ctx.services, action);
  }
};

/**
 * Owner commands that manage people from chat. Identities are never echoed:
 * the group may read the answer.
 *
 * @type {Record<string, CommandSpec>}
 */
export const PEOPLE_COMMANDS = {
  people: {
    usage: '/people',
    help: 'who Vespiary listens to, and what each may do',
    roles: OWNER_ONLY,
    /**
     * Lists people with aliases, roles and permissions.
     *
     * @param {CommandContext} ctx - Who asks
     * @returns {Promise<string>} The list
     */
    async run(ctx) {
      const people = await ctx.services.people.list();

      return [`**People** (${people.length})`, ...people.map(personLine)].join(
        '\n'
      );
    },
  },

  person: {
    usage: '/person <name>',
    help: "one person's roles, aliases, description and permissions",
    roles: OWNER_ONLY,
    /**
     * Describes one person, with the platforms they are linked on but not
     * their ids.
     *
     * @param {CommandContext} ctx - Who asks
     * @param {string[]} args - The name or alias
     * @returns {Promise<string>} The details
     */
    async run(ctx, [name]) {
      const person = await personArg(ctx, name, '/person <name>');
      const platforms = Object.keys(person.identities).map(platformLabel);

      return [
        personLine(person),
        person.description
          ? `Description: ${cutText(person.description, DESCRIPTION_SHOWN)}`
          : 'No description.',
        `Linked on: ${platforms.join(', ') || 'nothing yet'}`,
      ].join('\n');
    },
  },

  alias: {
    usage: '/alias <name> <alias> [alias...]',
    help: 'add names a person is also known by',
    roles: OWNER_ONLY,
    /**
     * Adds aliases to a person.
     *
     * @param {CommandContext} ctx - Who runs it
     * @param {string[]} args - The person, then the aliases
     * @returns {Promise<string>} The answer
     */
    async run(ctx, [name, ...aliases]) {
      const usage = '/alias <name> <alias> [alias...]';
      const person = await personArg(ctx, name, usage);

      if (aliases.length === 0) {
        throw new CommandError(`Usage: \`${usage}\``);
      }

      const updated = await ctx.services.people.update(person.id, {
        aliases: [...person.aliases, ...aliases],
      });

      await auditCommand(ctx, 'person.update', updated.id, { aliases });

      return `**${updated.name}** is also ${updated.aliases.join(', ')}.`;
    },
  },

  unalias: {
    usage: '/unalias <name> <alias>',
    help: 'remove an alias',
    roles: OWNER_ONLY,
    /**
     * Removes aliases from a person.
     *
     * @param {CommandContext} ctx - Who runs it
     * @param {string[]} args - The person, then the aliases to drop
     * @returns {Promise<string>} The answer
     */
    async run(ctx, [name, ...aliases]) {
      const person = await personArg(ctx, name, '/unalias <name> <alias>');
      const drop = new Set(aliases.map(alias => alias.toLowerCase()));
      const updated = await ctx.services.people.update(person.id, {
        aliases: person.aliases.filter(alias => !drop.has(alias.toLowerCase())),
      });

      await auditCommand(ctx, 'person.update', updated.id, {
        aliasesRemoved: aliases,
      });

      return `**${updated.name}** aliases: ${updated.aliases.join(', ') || 'none'}.`;
    },
  },

  describe: {
    usage: '/describe <name> <text>',
    help: "set a person's description (their role, what they may do)",
    roles: OWNER_ONLY,
    /**
     * Sets a person's description, the context the orchestrator reads about
     * them. `-` clears it.
     *
     * @param {CommandContext} ctx - Who runs it
     * @param {string[]} args - The person first
     * @param {string} [rest] - Everything after the command, whole
     * @returns {Promise<string>} The answer
     */
    async run(ctx, [name], rest = '') {
      const person = await personArg(ctx, name, '/describe <name> <text>');
      const text = rest.trim().slice(String(name).length).trim();
      const description = text === '-' ? '' : text;
      const updated = await ctx.services.people.update(person.id, {
        description,
      });

      await auditCommand(ctx, 'person.update', updated.id, {
        description: Boolean(description),
      });

      return description
        ? `Description of **${updated.name}** saved.`
        : `Description of **${updated.name}** cleared.`;
    },
  },

  allow: {
    usage: ALLOW_USAGE,
    help: 'take away what a person may do (giving more needs the dashboard)',
    roles: OWNER_ONLY,
    /**
     * Sets a person's own permissions, or `default` to clear them. Only what
     * takes something away: giving somebody more needs a passkey.
     *
     * @param {CommandContext} ctx - Who runs it
     * @param {string[]} args - The person, the actions, then options
     * @returns {Promise<string>} The answer
     */
    async run(ctx, [name, ...args]) {
      const person = await personArg(ctx, name, ALLOW_USAGE);

      if (args.length === 0) {
        throw new CommandError(`Usage: \`${ALLOW_USAGE}\``);
      }

      const permissions =
        args[0]?.toLowerCase() === 'default'
          ? null
          : parsePermissions(args, person);
      const updated = await ctx.services.people.update(
        person.id,
        { permissions },
        { check: refuseMore(ctx) }
      );

      await auditCommand(ctx, 'person.permissions', updated.id, {
        permissions,
      });

      const note = updated.roles.includes('owner')
        ? ' (an owner may always do everything)'
        : '';

      return `**${updated.name}** may ${describeRights(updated)}${note}.`;
    },
  },
};
