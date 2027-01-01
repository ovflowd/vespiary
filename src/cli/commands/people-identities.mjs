import { PLATFORMS } from '#config/constants.mjs';

import { choice, enc } from '../arguments.mjs';
import { bind, clientOptions } from '../context.mjs';
import { formatTime } from '../format.mjs';
import { parseDurationSec } from '../values.mjs';

/** @import { Command } from 'commander' */
/** @import { CommandContext, Io } from '../types.d.ts' */

export const PERSON_NAME = "the person's name";

/**
 * Warns about identities on platforms with no chat channel, which Vespiary
 * neither hears nor reaches until one is set up, as the dashboard's person
 * form marks them. Only advice: when the channels cannot be read, it says
 * nothing.
 *
 * @param {CommandContext} ctx - The command context
 * @param {[string, string][]} identities - Platform and id of each identity
 * @returns {Promise<void>}
 */
export const warnWithoutChannel = async (ctx, identities) => {
  if (identities.length === 0) {
    return;
  }

  const client = await ctx.client();
  const body = await client.get('/messaging/channels').catch(() => null);

  if (!body) {
    return;
  }

  const configured = new Set(
    body.channels.map((/** @type {any} */ channel) => channel.platform)
  );

  for (const [platform, id] of identities) {
    if (!configured.has(platform)) {
      ctx.out.warn(
        `no ${platform} channel is set up, so Vespiary neither hears nor reaches ${platform}:${id}; add one with \`vespiary messaging add ${platform}\``
      );
    }
  }
};

/**
 * Registers `people link-code`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} people - The `people` command
 * @returns {void}
 */
const registerLinkCode = (io, people) => {
  const linkCode = people
    .command('link-code')
    .argument('<name>', PERSON_NAME)
    .option(
      '--ttl <duration>',
      'validity, e.g. 15m (default) or 2h',
      parseDurationSec
    )
    .description(
      'one-time code the person sends as /link <code> from a chat to prove an identity'
    );

  bind(io, clientOptions(linkCode), async (ctx, name) => {
    const client = await ctx.client();
    const code = await client.post(
      `/people/${enc(name)}/link-code`,
      ctx.opts.ttl ? { ttlSec: ctx.opts.ttl } : {}
    );

    ctx.out.result(code, data => {
      ctx.out.line(
        `Send this from the chat app (in a private message to the bot): ${ctx.out.style('bold', `/link ${data.code}`)}`
      );
      ctx.out.line(
        ctx.out.style('dim', `expires ${formatTime(data.expiresAt)}`)
      );
    });
  });
};

/**
 * Registers `people names`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} people - The `people` command
 * @returns {void}
 */
const registerNames = (io, people) => {
  const names = people
    .command('names')
    .argument('[name]', `${PERSON_NAME}; everyone when left out`)
    .option('--force', 'look up names learned in the last day too')
    .description(
      'look up the names behind chat identities with the connected bots'
    );

  bind(io, clientOptions(names), async (ctx, name) => {
    const client = await ctx.client();
    const result = await client.post('/people/identity-names', {
      ...(name ? { person: name } : {}),
      ...(ctx.opts.force ? { force: true } : {}),
    });

    ctx.out.result(result, data =>
      ctx.out.success(
        `looked up ${data.looked} identities, ${data.learned} names changed`
      )
    );
  });
};

/**
 * Registers `people link`, `unlink`, `link-code` and `names`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} people - The `people` command
 * @returns {void}
 */
export const registerIdentityCommands = (io, people) => {
  const link = people
    .command('link')
    .argument('<name>', PERSON_NAME)
    .argument('<platform>', PLATFORMS.join('|'), choice(PLATFORMS, 'platform'))
    .argument(
      '<id>',
      "the person's id on that platform (phone JID, user id, ...)"
    )
    .description(
      'attach a chat identity to a person with no passkey, on the server only; unproven, so it cannot approve from chat'
    );

  bind(io, clientOptions(link), async (ctx, name, platform, id) => {
    const client = await ctx.client();
    const person = await client.post(`/people/${enc(name)}/identities`, {
      platform,
      id,
    });

    ctx.out.result(person, () =>
      ctx.out.success(`${person.name} linked to ${platform}:${id}`)
    );
    await warnWithoutChannel(ctx, [[platform, id]]);
  });

  const unlink = people
    .command('unlink')
    .argument('<name>', PERSON_NAME)
    .argument('<platform>', PLATFORMS.join('|'), choice(PLATFORMS, 'platform'))
    .argument('<id>', 'the identity to remove (see vespiary people show)')
    .description('remove a chat identity');

  bind(io, clientOptions(unlink), async (ctx, name, platform, id) => {
    const client = await ctx.client();
    const current = await client.get(`/people/${enc(name)}`);
    const person = await client.delete(
      `/people/${enc(current.id)}/identities/${enc(platform)}/${enc(id)}`
    );

    ctx.out.result(person ?? { name, platform, id }, () =>
      ctx.out.success(`${name} unlinked from ${platform}:${id}`)
    );
  });

  registerLinkCode(io, people);
  registerNames(io, people);
};
