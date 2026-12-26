import { hasErrorCode } from '#core/errors.mjs';
import { cutText } from '#core/text.mjs';
import {
  CHAT_KINDS,
  PERSON_ACTIONS,
  PERSON_ROLES,
} from '#services/constants.mjs';
import {
  describePermissions,
  effectivePermissions,
} from '#services/permissions.mjs';

import { auditCommand } from './command-audit.mjs';
import { CommandError } from './command-errors.mjs';
import { platformLabel } from './model.mjs';

/**
 * @import {
 *   ChatKind,
 *   Person,
 *   PersonAction,
 *   PersonPermissions,
 *   PersonRole,
 *   Platform,
 * } from '#services/types.d.ts'
 */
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
  const granted = describePermissions(effectivePermissions(person));

  return `- **${person.name}**${aliases}: ${person.roles.join(', ')}; may ${granted}`;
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
 * Reads a person by name or alias, or null when nobody has it.
 *
 * @param {CommandContext} ctx - Who runs it
 * @param {string} name - The name or alias
 * @returns {Promise<Person | null>} The person, or null
 */
const findPerson = async (ctx, name) => {
  try {
    return await ctx.services.people.get(name);
  } catch (error) {
    if (hasErrorCode(error, 'E_NOT_FOUND')) {
      return null;
    }

    throw error;
  }
};

/**
 * Links an identity to a person.
 *
 * @param {CommandContext} ctx - Who runs it
 * @param {Person} person - The person
 * @param {Platform} platform - This channel's platform
 * @param {string} platformId - The id to link
 * @returns {Promise<Person>} The person, linked
 */
const linkTo = (ctx, person, platform, platformId) =>
  ctx.services.people.link(person.id, platform, platformId);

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
 * `projects=a,b`, `chats=dm,group` and `channels=x,y`.
 *
 * @param {string[]} args - The arguments after the name
 * @returns {PersonPermissions} The permissions
 */
const parsePermissions = args => {
  const [actions = '', ...options] = args;
  /** @type {PersonPermissions} */
  const permissions = {
    actions: [],
    projects: null,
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
 * Owner commands that manage people from chat, so a trusted user can be added
 * from the phone. Identities are never echoed: the group may read the answer.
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

  trust: {
    usage: '/trust <platform id> <name> [role]',
    help: 'link an account on this platform to a person (added as member)',
    roles: OWNER_ONLY,
    /**
     * Links a platform id (a phone number on WhatsApp) to a person on this
     * channel's platform, adding the person when they are new.
     *
     * @param {CommandContext} ctx - Who runs it, where
     * @param {string[]} args - The platform id, the name and an optional role
     * @returns {Promise<string>} The answer
     */
    async run(ctx, [platformId, name, role = 'member']) {
      if (!platformId || !name) {
        throw new CommandError(
          'Usage: `/trust <platform id> <name> [role]`, e.g. `/trust +4915112345678 bob`'
        );
      }

      if (!PERSON_ROLES.includes(/** @type {PersonRole} */ (role))) {
        throw new CommandError(`Unknown role \`${role}\`.`);
      }

      const platform = /** @type {Platform} */ (ctx.platform);
      const existing = await findPerson(ctx, name);
      const linked = await (existing
        ? linkTo(ctx, existing, platform, platformId)
        : ctx.services.people.create({
            name,
            roles: [/** @type {PersonRole} */ (role)],
            identities: { [platform]: [platformId] },
          }));

      await auditCommand(ctx, 'person.link', linked.id, {
        platform,
        created: !existing,
      });

      return `${existing ? 'Linked' : 'Added'} **${linked.name}** on ${platformLabel(platform)}: ${linked.roles.join(', ')}.`;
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
    help: 'set what a person may do, or give them back their roles',
    roles: OWNER_ONLY,
    /**
     * Sets a person's own permissions, or `default` to clear them.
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
        args[0]?.toLowerCase() === 'default' ? null : parsePermissions(args);
      const updated = await ctx.services.people.update(person.id, {
        permissions,
      });

      await auditCommand(ctx, 'person.permissions', updated.id, {
        permissions,
      });

      const note = updated.roles.includes('owner')
        ? ' (an owner may always do everything)'
        : '';

      return `**${updated.name}** may ${describePermissions(effectivePermissions(updated))}${note}.`;
    },
  },
};
