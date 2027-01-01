import {
  assertNoTokenCutsChat,
  assertNoTokenSignIn,
} from '#access/no-token.mjs';
import { assertConfirmed } from '#access/sensitive.mjs';
import { audit } from '#api/audit.mjs';
import { actorOf, authOf } from '#api/auth/caller.mjs';
import { readableBy, requireAdmin, requireRead } from '#api/auth/guard.mjs';
import { channelSentence, settingsAction } from '#api/sensitive-words.mjs';
import { validate } from '#api/validation.mjs';
import { conflict, notFound } from '#core/errors.mjs';
import {
  requireTerms,
  recordTerms,
  readWithoutTerms,
} from '#integrations/terms.mjs';
import { protectedChannelOptions } from '#services/settings-owners.mjs';

import { channelsWithWeb } from '../web-chat.mjs';
import {
  describeChannel,
  findChannel,
  keepFromTokens,
  removeChannel,
  updateChannels,
} from './channel-store.mjs';
import { channelParams, createBody, groupBody, patchBody } from './schemas.mjs';

/** @import { FastifyReply, FastifyRequest } from 'fastify' */
/** @import { SensitiveAction } from '#access/sensitive.mjs' */
/** @import { z } from 'zod' */
/** @import { RouteSpec } from '#api/types.d.ts' */
/** @import { ChannelConfig, MessagingRouteContext } from '../types.d.ts' */

/**
 * Picks a free id for a new channel: the platform name, then `<platform>-2`,
 * `-3` and so on.
 *
 * @param {ChannelConfig[]} channels - Existing channels
 * @param {string} platform - The new channel's platform
 * @returns {string} The first free id
 */
const freeId = (channels, platform) => {
  const taken = new Set(channels.map(channel => channel.id));
  let id = platform;

  for (let n = 2; taken.has(id); n++) {
    id = `${platform}-${n}`;
  }

  return id;
};

/**
 * Applies a channel update: secrets set to null are removed, options are
 * merged.
 *
 * @param {ChannelConfig} current - The channel as stored
 * @param {z.output<typeof patchBody>} patch - The update
 * @returns {ChannelConfig} The updated channel
 */
const patched = (current, patch) => {
  const { secrets: changes, options, ...rest } = patch;
  const secrets = { ...current.secrets };

  for (const [key, value] of Object.entries(changes ?? {})) {
    if (value === null) {
      delete secrets[key];
    } else {
      secrets[key] = value;
    }
  }

  return {
    ...current,
    ...rest,
    secrets,
    options: { ...current.options, ...options },
  };
};

/**
 * Lists every channel with its status, secret references and options.
 *
 * @param {MessagingRouteContext} ctx - Route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<{ channels: object[] }>} The channels
 */
const listChannels = async (ctx, request) => {
  const messaging = await ctx.services.settings.get('messaging');
  const channels = [];

  for (const config of channelsWithWeb(messaging)) {
    const described = await describeChannel(ctx, config);

    channels.push({
      ...described,
      secrets: config.secrets,
      options: config.options,
    });
  }

  return { channels: readableBy(authOf(request), channels) };
};

/**
 * Adding a channel that talks to a server of its own, or has an option
 * nobody has looked at, before the review of terms that comes with it is
 * used up.
 *
 * @param {MessagingRouteContext} _ctx - Route context
 * @param {FastifyRequest} request - The request
 * @returns {SensitiveAction | null} The action
 */
const addsServer = (_ctx, request) => {
  const input = readWithoutTerms(createBody, request);
  const names = protectedChannelOptions(undefined, input);
  const channel = { ...input, id: input.id ?? input.platform };

  return names.length
    ? { line: 'commands', sentence: channelSentence(channel, names) }
    : null;
};

/**
 * Adds a chat channel to the messaging settings (admin only), picking a free
 * id.
 *
 * @param {MessagingRouteContext} ctx - Route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<ChannelConfig>} The channel created
 */
const createChannel = async (ctx, request, reply) => {
  const receipt = await requireTerms(
    ctx.services,
    request,
    '/messaging/channels'
  );
  const input = validate(createBody, request.body, 'channel');
  const { by } = actorOf(request);
  return ctx.services.kv.transaction(async () => {
    let id = input.id;
    const channels = await updateChannels(
      ctx,
      list => {
        id ??= freeId(list, input.platform);

        if (list.some(channel => channel.id === id)) {
          throw conflict(`messaging channel ${id} already exists`);
        }

        return [...list, { ...input, id: /** @type {string} */ (id) }];
      },
      by,
      changes => assertNoTokenSignIn(authOf(request), changes)
    );
    const created = /** @type {ChannelConfig} */ (
      channels.find(channel => channel.id === id)
    );

    await recordTerms(ctx.services, receipt, created.id);
    await audit(ctx.services, request, {
      action: 'messaging.channel.create',
      target: created.id,
      data: { platform: created.platform },
    });
    reply.status(201);

    return created;
  });
};

/**
 * Describes one channel, with its secret references and options.
 *
 * @param {MessagingRouteContext} ctx - Route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<object>} The channel
 */
const getChannel = async (ctx, request) => {
  const { id } = validate(channelParams, request.params, 'params');
  const config = await findChannel(ctx, id);
  const described = await describeChannel(ctx, config);

  return readableBy(authOf(request), {
    ...described,
    secrets: config.secrets,
    options: config.options,
  });
};

/**
 * Describes one channel's status.
 *
 * @param {MessagingRouteContext} ctx - Route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<object>} The channel's view
 */
const getStatus = async (ctx, request) => {
  const { id } = validate(channelParams, request.params, 'params');
  const config = await findChannel(ctx, id);
  const described = await describeChannel(ctx, config);

  return readableBy(authOf(request), described);
};

/**
 * Updates a channel's settings.
 *
 * @param {MessagingRouteContext} ctx - Route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<ChannelConfig | undefined>} The channel as saved
 */
const patchChannel = async (ctx, request) => {
  const { id } = validate(channelParams, request.params, 'params');
  const patch = validate(patchBody, request.body, 'channel update');
  return ctx.services.kv.transaction(async () => {
    const channels = await updateChannels(
      ctx,
      list => {
        const index = list.findIndex(channel => channel.id === id);
        const current = list[index];

        if (!current) {
          throw notFound(`messaging channel ${id} not found`);
        }

        list[index] = patched(current, patch);

        return list;
      },
      actorOf(request).by,
      async changes => {
        assertNoTokenSignIn(authOf(request), changes);
        assertNoTokenCutsChat(authOf(request), changes);
        await assertConfirmed(ctx, authOf(request), settingsAction(changes));
      }
    );
    const { secrets, ...visible } = patch;

    await audit(ctx.services, request, {
      action: 'messaging.channel.update',
      target: id,
      data: {
        ...visible,
        replacedKeys: secrets ? Object.keys(secrets) : undefined,
      },
    });

    return channels.find(channel => channel.id === id);
  });
};

/**
 * Removes a channel and the data its adapter kept.
 *
 * @param {MessagingRouteContext} ctx - Route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<void>}
 */
const deleteChannel = async (ctx, request, reply) => {
  const { id } = validate(channelParams, request.params, 'params');

  await keepFromTokens(ctx, authOf(request), id);

  return ctx.services.kv.transaction(async () => {
    await removeChannel(ctx, id, actorOf(request).by);
    await audit(ctx.services, request, {
      action: 'messaging.channel.delete',
      target: id,
    });
    reply.status(204);
  });
};

/**
 * Points a channel at a group.
 *
 * @param {MessagingRouteContext} ctx - Route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<ChannelConfig | undefined>} The channel as saved
 */
const setGroup = async (ctx, request) => {
  const { id } = validate(channelParams, request.params, 'params');
  const { group } = validate(groupBody, request.body, 'group');
  const channels = await updateChannels(
    ctx,
    list => {
      const current = list.find(channel => channel.id === id);

      if (!current) {
        throw notFound(`messaging channel ${id} not found`);
      }

      current.group = group;

      return list;
    },
    actorOf(request).by
  );

  await audit(ctx.services, request, {
    action: 'messaging.channel.group',
    target: id,
    data: { group },
  });

  return channels.find(channel => channel.id === id);
};

/**
 * Channel configuration, through the settings service (shared store, any node).
 *
 * @type {RouteSpec<MessagingRouteContext>[]}
 */
export const CHANNEL_ROUTES = [
  {
    method: 'GET',
    url: '/messaging/channels',
    preHandler: requireRead(),
    handler: listChannels,
  },
  {
    method: 'POST',
    url: '/messaging/channels',
    preHandler: requireAdmin(),
    sensitive: { lines: ['commands'], action: addsServer },
    handler: createChannel,
  },
  {
    method: 'GET',
    url: '/messaging/channels/:id',
    preHandler: requireRead(),
    handler: getChannel,
  },
  {
    method: 'PATCH',
    url: '/messaging/channels/:id',
    preHandler: requireAdmin(),
    // Compared with the channel as it is, inside the write.
    sensitive: { lines: ['commands'] },
    handler: patchChannel,
  },
  {
    method: 'DELETE',
    url: '/messaging/channels/:id',
    preHandler: requireAdmin(),
    handler: deleteChannel,
  },
  {
    method: 'POST',
    url: '/messaging/channels/:id/group',
    preHandler: requireAdmin(),
    handler: setGroup,
  },
  {
    method: 'GET',
    url: '/messaging/channels/:id/status',
    preHandler: requireRead(),
    handler: getStatus,
  },
];
