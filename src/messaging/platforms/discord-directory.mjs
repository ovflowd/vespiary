import { invalid } from '#core/errors.mjs';

import {
  DISCORD_MISSING_ACCESS,
  DISCORD_MEMBER_PAGE,
  DISCORD_MEMBER_PAGES,
} from '../constants.mjs';

/** @import * as DiscordModule from 'discord.js' */

/**
 * @import {
 *   Client,
 *   Collection,
 *   GuildMember,
 *   SendableChannels,
 * } from 'discord.js'
 */
/** @import { GroupInfo, MemberInfo, UserNames } from '../types.d.ts' */

/**
 * The Discord error code of a failure.
 *
 * @param {unknown} error - Anything thrown
 * @returns {number} The code, or 0
 */
export const discordCode = error =>
  Number(/** @type {{ code?: unknown }} */ (error)?.code ?? 0);

/**
 * Every text and announcement channel in the servers the bot is in.
 *
 * @param {Client} client - The connected client
 * @param {typeof DiscordModule} library - discord.js, for its constants
 * @returns {GroupInfo[]} The channels, by name
 */
export const listGuildChannels = (client, { ChannelType }) => {
  /** @type {GroupInfo[]} */
  const out = [];

  for (const guild of client.guilds.cache.values()) {
    for (const item of guild.channels.cache.values()) {
      if (
        item.type === ChannelType.GuildText ||
        item.type === ChannelType.GuildAnnouncement
      ) {
        out.push({
          id: item.id,
          name: `${guild.name} #${item.name}`,
          size: guild.memberCount ?? null,
        });
      }
    }
  }

  return out.toSorted((a, b) => a.name.localeCompare(b.name));
};

/**
 * One page of server members.
 *
 * @param {SendableChannels & { guild: any }} target - A server channel
 * @param {string | undefined} after - The last member id of the previous page
 * @returns {Promise<Collection<string, GuildMember>>} The page
 */
const memberPage = async (target, after) => {
  try {
    return await target.guild.members.list({
      limit: DISCORD_MEMBER_PAGE,
      ...(after ? { after } : {}),
    });
  } catch (error) {
    if (discordCode(error) === DISCORD_MISSING_ACCESS) {
      throw invalid(
        'turn on the Server Members intent for the bot in the Discord Developer Portal',
        undefined,
        error
      );
    }

    throw error;
  }
};

/**
 * The people who can see a server channel. Listed over REST, not from the cache
 * (which holds only members seen since boot). Discord serves the list only with
 * the Server Members intent turned on in the Developer Portal; the gateway does
 * not need it.
 *
 * @param
 * {SendableChannels & { guild: any, permissionsFor: (member: GuildMember) => any }}
 * target - A server channel
 * @param {typeof DiscordModule} library - discord.js, for its constants
 * @returns {Promise<MemberInfo[]>} The members
 */
export const listChannelMembers = async (target, { PermissionFlagsBits }) => {
  /** @type {GuildMember[]} */
  const everyone = [];
  /** @type {string | undefined} */
  let after;

  for (let page = 0; page < DISCORD_MEMBER_PAGES; page++) {
    const batch = await memberPage(target, after);

    everyone.push(...batch.values());

    if (batch.size < DISCORD_MEMBER_PAGE) {
      break;
    }

    after = batch.lastKey();
  }

  return everyone
    .filter(
      member =>
        !member.user?.bot &&
        target.permissionsFor(member)?.has(PermissionFlagsBits.ViewChannel)
    )
    .map(member => ({
      platformId: member.id,
      displayName: member.displayName ?? null,
      admin: Boolean(
        member.permissions?.has?.(PermissionFlagsBits.Administrator)
      ),
    }));
};

/**
 * What Discord calls a user.
 *
 * @param {Client} client - The logged-in client
 * @param {string} id - The user id
 * @returns {Promise<UserNames>} The names
 */
export const describeDiscordUser = async (client, id) => {
  const user = await client.users.fetch(id);

  return {
    displayName: user.globalName ?? null,
    username: user.username ?? null,
  };
};
