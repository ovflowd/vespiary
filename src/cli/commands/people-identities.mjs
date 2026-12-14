import { PLATFORMS } from '#config/constants.mjs';

import { choice, enc } from '../arguments.mjs';
import { bind, clientOptions } from '../context.mjs';
import { formatTime } from '../format.mjs';
import { parseDurationSec } from '../values.mjs';

/** @import { Command } from 'commander' */
/** @import { Io } from '../types.d.ts' */

export const PERSON_NAME = "the person's name";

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
        `Send this from the chat app (group or DM with the bot): ${ctx.out.style('bold', `/link ${data.code}`)}`
      );
      ctx.out.line(
        ctx.out.style('dim', `expires ${formatTime(data.expiresAt)}`)
      );
    });
  });
};

/**
 * Registers `people link`, `unlink` and `link-code`.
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
    .description('attach a chat identity to a person');

  bind(io, clientOptions(link), async (ctx, name, platform, id) => {
    const client = await ctx.client();
    const person = await client.post(`/people/${enc(name)}/identities`, {
      platform,
      id,
    });

    ctx.out.result(person, () =>
      ctx.out.success(`${person.name} linked to ${platform}:${id}`)
    );
  });

  const unlink = people
    .command('unlink')
    .argument('<name>', PERSON_NAME)
    .argument('<platform>', PLATFORMS.join('|'), choice(PLATFORMS, 'platform'))
    .argument('<id>', 'the identity to remove (see vespiary people show)')
    .description('remove a chat identity');

  bind(io, clientOptions(unlink), async (ctx, name, platform, id) => {
    const client = await ctx.client();
    const person = await client.delete(
      `/people/${enc(name)}/identities/${enc(platform)}/${enc(id)}`
    );

    ctx.out.result(person ?? { name, platform, id }, () =>
      ctx.out.success(`${name} unlinked from ${platform}:${id}`)
    );
  });

  registerLinkCode(io, people);
};
