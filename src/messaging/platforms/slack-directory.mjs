import {
  SLACK_LOOKUPS_AT_ONCE,
  SLACK_PAGE_LIMIT,
  SLACK_PAGE_SIZE,
} from '../constants.mjs';

/** @import { App } from '@slack/bolt' */
/** @import { Logger } from 'pino' */
/** @import { GroupInfo, MemberInfo, UserNames } from '../types.d.ts' */

/** @typedef {App['client']} SlackClient */

/**
 * Bolt's logger interface on top of pino; Bolt's info lines are debug noise
 * here.
 */
export class BoltLogger {
  #log;
  #level = 'info';

  /**
   * Wraps a pino logger.
   *
   * @param {Logger} log - The logger
   */
  constructor(log) {
    this.#log = log;
  }

  /**
   * Logs at debug.
   *
   * @param {...unknown} parts - Message parts
   * @returns {void}
   */
  debug(...parts) {
    this.#log.debug(parts.map(String).join(' '));
  }

  /**
   * Logs at debug.
   *
   * @param {...unknown} parts - Message parts
   * @returns {void}
   */
  info(...parts) {
    this.#log.debug(parts.map(String).join(' '));
  }

  /**
   * Logs at warn.
   *
   * @param {...unknown} parts - Message parts
   * @returns {void}
   */
  warn(...parts) {
    this.#log.warn(parts.map(String).join(' '));
  }

  /**
   * Logs at error.
   *
   * @param {...unknown} parts - Message parts
   * @returns {void}
   */
  error(...parts) {
    this.#log.error(parts.map(String).join(' '));
  }

  /**
   * Records the level Bolt asks for; pino's own level decides what is written.
   *
   * @param {string} level - The level
   * @returns {void}
   */
  setLevel(level) {
    this.#level = level;
  }

  /**
   * The level Bolt last set.
   *
   * @returns {any} The level
   */
  getLevel() {
    return this.#level;
  }

  /**
   * Ignored: pino's bindings name the component.
   *
   * @returns {void}
   */
  setName() {}
}

/**
 * Collects a paginated Slack listing, up to a fixed number of pages.
 *
 * @template T
 * @param
 * {(cursor: string | undefined) => Promise<{ items: T[], next: string | undefined }>}
 * fetchPage - Fetches one page
 * @returns {Promise<T[]>} Every item
 */
const paginate = async fetchPage => {
  /** @type {T[]} */
  const out = [];
  /** @type {string | undefined} */
  let cursor;

  for (let page = 0; page < SLACK_PAGE_LIMIT; page++) {
    const { items, next } = await fetchPage(cursor);

    out.push(...items);
    cursor = next;

    if (!cursor) {
      break;
    }
  }

  return out;
};

/**
 * The public and private channels the bot can see.
 *
 * @param {SlackClient} client - Slack Web API client
 * @returns {Promise<GroupInfo[]>} The channels, by name
 */
export const listChannels = async client => {
  const channels = await paginate(async cursor => {
    const result = await client.conversations.list({
      types: 'public_channel,private_channel',
      exclude_archived: true,
      limit: SLACK_PAGE_SIZE,
      ...(cursor ? { cursor } : {}),
    });

    return {
      items: result.channels ?? [],
      next: result.response_metadata?.next_cursor,
    };
  });

  return channels
    .flatMap(item =>
      item.id
        ? [
            {
              id: item.id,
              name: `#${item.name}`,
              size: item.num_members ?? null,
            },
          ]
        : []
    )
    .toSorted((a, b) => a.name.localeCompare(b.name));
};

/**
 * Looks people up in batches and keeps those who are not bots.
 *
 * @param {SlackClient} client - Slack Web API client
 * @param {string[]} ids - User ids
 * @returns {Promise<MemberInfo[]>} The people
 */
const describeUsers = async (client, ids) => {
  /** @type {MemberInfo[]} */
  const out = [];

  for (let start = 0; start < ids.length; start += SLACK_LOOKUPS_AT_ONCE) {
    const batch = ids.slice(start, start + SLACK_LOOKUPS_AT_ONCE);
    const infos = await Promise.all(
      batch.map(id => client.users.info({ user: id }))
    );

    for (const [index, { user }] of infos.entries()) {
      if (!user?.is_bot) {
        out.push({
          platformId: /** @type {string} */ (batch[index]),
          displayName:
            user?.profile?.display_name ||
            user?.real_name ||
            user?.name ||
            null,
          admin: Boolean(user?.is_admin),
        });
      }
    }
  }

  return out;
};

/**
 * The people in a channel, without the bot.
 *
 * @param {SlackClient} client - Slack Web API client
 * @param {string} group - Channel id
 * @param {string | null} botUserId - The bot's user id
 * @returns {Promise<MemberInfo[]>} The members
 */
export const listChannelMembers = async (client, group, botUserId) => {
  const ids = await paginate(async cursor => {
    const result = await client.conversations.members({
      channel: group,
      limit: SLACK_PAGE_SIZE,
      ...(cursor ? { cursor } : {}),
    });

    return {
      items: (result.members ?? []).filter(id => id !== botUserId),
      next: result.response_metadata?.next_cursor,
    };
  });

  return describeUsers(client, ids);
};

/**
 * What Slack calls a user.
 *
 * @param {SlackClient} client - Slack Web API client
 * @param {string} id - The user id
 * @returns {Promise<UserNames | null>} The names, or null for no such user
 */
export const describeSlackUser = async (client, id) => {
  const { user } = await client.users.info({ user: id });
  if (!user) {
    return null;
  }

  return {
    displayName: user.profile?.display_name || user.real_name || null,
    username: user.name || null,
  };
};
