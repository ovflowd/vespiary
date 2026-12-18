import { HOUR_MS } from '#core/constants.mjs';
import { PERSON_ROLES } from '#services/constants.mjs';

import { choice, enc, list } from '../arguments.mjs';
import { bind, clientOptions } from '../context.mjs';
import { formatTime } from '../format.mjs';
import { parseDurationSec } from '../values.mjs';
import { PERSON_NAME } from './people-identities.mjs';

/** @import { Command } from 'commander' */
/** @import { Column, CommandContext, Io } from '../types.d.ts' */

const HOUR_SEC = HOUR_MS / 1000;

/**
 * The name of the person a row belongs to.
 *
 * @param {any} row - A passkey, session or invite
 * @returns {string} The person's name, or nothing
 */
export const personCell = row => row.person?.name ?? '';

/** @type {Column[]} */
export const PASSKEY_COLUMNS = [
  { key: 'id', max: 24 },
  { key: 'label' },
  { key: 'person', get: personCell },
  { key: 'created', from: 'createdAt', format: 'time' },
  { key: 'lastUsed', label: 'last used', from: 'lastUsedAt', format: 'time' },
  { key: 'transports' },
];

/** @type {Column[]} */
export const INVITE_COLUMNS = [
  { key: 'idHash', label: 'id' },
  { key: 'person', get: personCell },
  { key: 'label' },
  { key: 'expires', from: 'expiresAt', format: 'time' },
];

/**
 * Adds the options of an invite: roles that add a new person, the passkey's
 * suggested name and the validity.
 *
 * @param {Command} command - `people invite` or `auth invite`
 * @returns {Command} The same command
 */
export const inviteOptions = command =>
  command
    .option(
      '--role <roles>',
      `add the person first, with these roles: ${PERSON_ROLES.join('|')} (comma-separated)`,
      list
    )
    .option('--label <label>', 'a name to suggest for the new passkey')
    .option(
      '--ttl <duration>',
      'validity, 1h to 30d (default 24h)',
      parseDurationSec
    );

/**
 * Creates a one-time invite that adds a passkey for a person, adding them
 * first when `--role` is given.
 *
 * @param {CommandContext} ctx - The command context
 * @param {string} name - The person's name
 * @returns {Promise<void>}
 */
export const createInvite = async (ctx, name) => {
  /** @type {string[] | undefined} */
  const roles = ctx.opts.role;

  for (const role of roles ?? []) {
    choice(PERSON_ROLES, 'role')(role);
  }

  const client = await ctx.client();
  const invite = await client.post('/auth/invites', {
    person: roles ? { name, roles } : name,
    ...(ctx.opts.label ? { label: ctx.opts.label } : {}),
    ...(ctx.opts.ttl
      ? { ttlHours: Math.max(1, Math.ceil(ctx.opts.ttl / HOUR_SEC)) }
      : {}),
  });

  ctx.out.result(invite, data => {
    if (data.created) {
      ctx.out.success(`added ${data.person.name} (${roles?.join(', ')})`);
    }

    ctx.out.line(data.url ?? `invite code: ${data.code}`);
    ctx.out.line(
      ctx.out.style(
        'dim',
        `adds a passkey for ${data.person.name}, who may do on the dashboard what their roles allow; expires ${formatTime(data.expiresAt)}; usable once`
      )
    );
  });
};

/**
 * Lists one person's passkeys and open invites.
 *
 * @param {CommandContext} ctx - The command context
 * @param {string} name - The person's name
 * @returns {Promise<void>}
 */
const listAccess = async (ctx, name) => {
  const client = await ctx.client();
  const person = await client.get(`/people/${enc(name)}`);
  const passkeys = await client.get('/auth/passkeys');
  const invites = await client.get('/auth/invites');
  /**
   * Whether a passkey or invite is this person's.
   *
   * @param {any} row - The passkey or invite
   * @returns {boolean} True for theirs
   */
  const own = row => row.person?.id === person.id;
  const body = {
    person: { id: person.id, name: person.name },
    passkeys: passkeys.passkeys.filter(own),
    invites: invites.invites.filter(own),
  };

  ctx.out.result(body, data => {
    ctx.out.table(data.passkeys, PASSKEY_COLUMNS, {
      empty: `${person.name} has no passkey: \`vespiary people invite ${person.name}\` makes a link`,
    });

    if (data.invites.length > 0) {
      ctx.out.line('');
      ctx.out.table(data.invites, INVITE_COLUMNS);
    }
  });
};

/**
 * Registers `people invite` and `people passkeys`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} people - The `people` command
 * @returns {void}
 */
export const registerAccessCommands = (io, people) => {
  const invite = people
    .command('invite')
    .argument('<name>', PERSON_NAME)
    .description(
      'one-time link that adds a dashboard passkey for a person (with --role, adds the person first)'
    );

  bind(io, clientOptions(inviteOptions(invite)), createInvite);

  const passkeys = people
    .command('passkeys')
    .argument('<name>', PERSON_NAME)
    .description("a person's dashboard passkeys and open invites");

  bind(io, clientOptions(passkeys), listAccess);
};
