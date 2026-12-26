import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  ChannelType,
  Collection,
  Events,
  GatewayIntentBits,
  MessageFlags,
  Partials,
  PermissionFlagsBits,
} from 'discord.js';

import { describeDiscordUser } from '../discord-directory.mjs';
import { createPlatform } from '../discord.mjs';
import {
  EventEmitter,
  platformOptions,
  record,
  tick,
} from './fixtures/fakes.mjs';

const CHANNEL = '1100000000000000001';
const BOT_ID = '1200000000000000001';
const ALICE = {
  id: '1300000000000000001',
  bot: false,
  username: 'alice',
  globalName: 'Alice',
};
const BOB = {
  id: '1300000000000000002',
  bot: false,
  username: 'bob',
  globalName: 'Bob',
};
const HIDDEN = {
  id: '1300000000000000003',
  bot: false,
  username: 'eve',
  globalName: 'Eve',
};

/**
 * @param {{ id: string, bot?: boolean }} user
 * @param {string} displayName
 * @param {boolean} [admin]
 * @returns
 * {{ id: string; displayName: string; user: { id: string; bot?: boolean; }; permissions: { has: (flag: bigint) => boolean; }; }}
 */
const member = (user, displayName, admin = false) => ({
  id: user.id,
  displayName,
  user,
  permissions: {
    has: (/** @type {bigint} */ flag) =>
      admin && flag === PermissionFlagsBits.Administrator,
  },
});

/**
 * @param {{ gateway?: Promise<void>, loginError?: Error, dmError?: any, membersError?: any, crowd?: number }} [options]
 * @returns
 * {{ lib: { Client: new (...args: never[]) => EventEmitter;
 *   GatewayIntentBits: typeof GatewayIntentBits;
 *   Partials: typeof Partials;
 *   Events: typeof Events;
 *   MessageFlags: typeof MessageFlags;
 *   ChannelType: typeof ChannelType;
 *   PermissionFlagsBits: typeof PermissionFlagsBits;
 *   };
 *   sent: any[];
 *   memberQueries: { limit: number;
 *   after?: string;
 *   }[];
 *   client: () => any;
 *   }}
 */
function fakeDiscord(options = {}) {
  /** @type {any[]} */
  const sent = [];
  /** @type {{ limit: number, after?: string }[]} */
  const memberQueries = [];
  /** @type {any} */
  let instance = null;
  const textChannel = {
    id: CHANNEL,
    isSendable: () => true,
    isDMBased: () => false,
    /**
     * @param {any} payload
     * @returns {Promise<{ id: string; }>}
     */
    send: async payload => {
      sent.push({ to: CHANNEL, payload });
      return { id: `S${sent.length}` };
    },
    messages: {
      /**
       * @param {string} id
       * @returns {Promise<{ id: string; react: (emoji: string) => Promise<void>; }>}
       */
      fetch: async id => ({
        id,
        /** @param {string} emoji */
        react: async emoji => {
          sent.push({ react: emoji, id });
        },
      }),
    },
    /**
     * @param {{ id: string }} candidate
     * @returns {{ has: (flag: bigint) => boolean; }}
     */
    permissionsFor: candidate => ({
      has: (/** @type {bigint} */ flag) =>
        flag === PermissionFlagsBits.ViewChannel && candidate.id !== HIDDEN.id,
    }),
    guild: {
      members: {
        /**
         * @param {{ limit: number, after?: string }} query
         * @returns
         * {Promise<Collection<string, { id: string; displayName: string; user: { id: string; bot?: boolean; }; permissions: { has: (flag: bigint) => boolean; }; }>>}
         */
        list: async query => {
          if (options.membersError) {
            throw options.membersError;
          }
          const everyone = [
            member(ALICE, 'Alice', true),
            member({ id: BOT_ID, bot: true }, 'Bot'),
            member(BOB, 'Bob'),
            member(HIDDEN, 'Eve'),
            ...Array.from({ length: options.crowd ?? 0 }, (_, index) =>
              member(
                { id: String(1_400_000_000_000_000_000n + BigInt(index)) },
                `Guest ${index}`
              )
            ),
          ];
          const start = query.after
            ? everyone.findIndex(item => item.id === query.after) + 1
            : 0;
          memberQueries.push(query);
          return new Collection(
            everyone
              .slice(start, start + query.limit)
              .map(item => [item.id, item])
          );
        },
      },
    },
  };
  class Client extends EventEmitter {
    rest = { request: async () => {} };
    /** @param {any} config */
    constructor(config) {
      super();
      this.config = config;
      this.user = /** @type {any} */ (null);
      this.destroyed = false;
      this.channels = {
        fetch: async (/** @type {string} */ id) =>
          id === CHANNEL ? textChannel : null,
      };
      this.users = {
        fetch: async (/** @type {string} */ id) => ({
          id,
          createDM: async () => ({
            /**
             * @param {any} payload
             * @returns {Promise<{ id: string; }>}
             */
            send: async payload => {
              if (options.dmError) {
                throw options.dmError;
              }
              sent.push({ to: id, payload });
              return { id: `D${sent.length}` };
            },
          }),
        }),
      };
      this.guilds = {
        cache: new Map([
          [
            'g1',
            {
              name: 'Home',
              memberCount: 3,
              channels: {
                cache: new Map([
                  [
                    'c1',
                    {
                      id: CHANNEL,
                      name: 'general',
                      type: ChannelType.GuildText,
                    },
                  ],
                  [
                    'c2',
                    { id: 'v1', name: 'voice', type: ChannelType.GuildVoice },
                  ],
                ]),
              },
            },
          ],
        ]),
      };
      instance = this;
    }
    /**
     * @param {string} token
     * @returns {Promise<string>}
     */
    async login(token) {
      this.token = token;
      await options.gateway;
      if (options.loginError) {
        throw options.loginError;
      }
      this.user = { id: BOT_ID, tag: 'Vespiary#0001' };
      this.emit(Events.ClientReady, this);
      return token;
    }
    async destroy() {
      this.destroyed = true;
    }
  }
  return {
    lib: {
      Client,
      GatewayIntentBits,
      Partials,
      Events,
      MessageFlags,
      ChannelType,
      PermissionFlagsBits,
    },
    sent,
    memberQueries,
    client: () => instance,
  };
}

/**
 * @param {Parameters<typeof fakeDiscord>[0]} [options]
 * @returns
 * {Promise<{ fake: ReturnType<typeof fakeDiscord>; platform: ReturnType<typeof createPlatform>; seen: ReturnType<typeof record> }>}
 */
async function setup(options) {
  const fake = fakeDiscord(options);
  const platform = createPlatform(
    platformOptions(
      { platform: 'discord', group: CHANNEL },
      { secrets: { botToken: 'tok' }, lib: fake.lib }
    )
  );
  const seen = record(platform);
  await platform.start();
  return { fake, platform, seen };
}

/**
 * @param {Partial<Record<string, any>>} extra
 * @returns
 * {{ id: string;
 *   channelId: string;
 *   guildId: string;
 *   author: { id: string;
 *   bot: boolean;
 *   username: string;
 *   globalName: string;
 *   };
 *   content: string;
 *   createdTimestamp: number;
 *   mentions: { users: Map<any, any>;
 *   };
 *   attachments: Map<any, any>;
 *   flags: { has: () => boolean;
 *   };
 *   }}
 */
const message = extra => ({
  id: 'M1',
  channelId: CHANNEL,
  guildId: 'g1',
  author: ALICE,
  content: '',
  createdTimestamp: 1_765_000_000_000,
  mentions: { users: new Map() },
  attachments: new Map(),
  flags: { has: () => false },
  ...extra,
});

describe('discord platform', () => {
  it('logs in with the intents it needs and reports the account', async () => {
    const { fake, platform } = await setup();
    assert.equal(platform.status().status, 'connected');
    assert.equal(platform.status().account, 'Vespiary#0001');
    const intents = fake.client().config.intents;
    assert.ok(intents.includes(GatewayIntentBits.MessageContent));
    assert.ok(intents.includes(GatewayIntentBits.DirectMessages));
    await platform.stop();
    assert.equal(fake.client().destroyed, true);
  });

  it('destroys a client stopped during its login only once that is over', async () => {
    /** @type {PromiseWithResolvers<void>} */
    const gateway = Promise.withResolvers();
    const fake = fakeDiscord({ gateway: gateway.promise });
    const platform = createPlatform(
      platformOptions({ platform: 'discord' }, { lib: fake.lib })
    );
    const started = platform.start();
    await tick();
    const stopped = platform.stop();
    await tick();
    assert.equal(fake.client().destroyed, false);
    gateway.resolve();
    await started;
    await stopped;
    assert.equal(fake.client().destroyed, true);
    assert.equal(platform.status().status, 'stopped');
  });

  it('explains a missing Message Content intent and bad tokens', async () => {
    const intents = await setup({
      loginError: new Error('Used disallowed intents'),
    });
    assert.match(
      intents.platform.status().detail ?? '',
      /Message Content intent/
    );
    assert.equal(intents.platform.status().reason, null, 'not the token');
    const token = await setup({
      loginError: new Error('An invalid token was provided.'),
    });
    assert.equal(token.platform.status().detail, 'invalid bot token');
    assert.equal(token.platform.status().reason, 'credentials');
  });

  it('tracks gateway reconnects', async () => {
    const { fake, platform } = await setup();
    fake.client().emit(Events.ShardReconnecting);
    assert.equal(platform.status().status, 'connecting');
    fake.client().emit(Events.ShardResume);
    assert.equal(platform.status().status, 'connected');
  });

  it('reports a disconnect discord.js gives up on as an error, with the reason', async () => {
    const { fake, platform } = await setup();
    fake.client().emit(Events.ShardDisconnect, { code: 4014 }, 0);
    assert.deepEqual(
      [platform.status().status, platform.status().detail],
      [
        'error',
        'enable the Message Content intent for the bot in the Discord Developer Portal',
      ]
    );
    assert.equal(platform.status().reason, null);
    fake.client().emit(Events.ShardDisconnect, { code: 4004 }, 0);
    assert.equal(platform.status().detail, 'invalid bot token');
    assert.equal(platform.status().reason, 'credentials');
  });

  it("keeps a group message within Discord's 2000 characters, mention tags included", async () => {
    const { fake, platform } = await setup();
    await platform.sendGroup({
      text: 'x'.repeat(1990),
      mentions: [{ platformId: ALICE.id, name: 'Alice' }],
    });
    const content = String(fake.sent.at(-1)?.payload.content);
    assert.equal(content.length, 2000);
    assert.ok(content.endsWith(`<@${ALICE.id}>`));
  });

  it('normalizes messages: mention prefix, replies to the bot and voice messages', async () => {
    const { fake, seen } = await setup();
    fake.client().emit(
      Events.MessageCreate,
      message({
        content: `<@${BOT_ID}> yes K7Q2`,
        mentions: { users: new Map([[BOT_ID, {}]]) },
        reference: { messageId: 'S1' },
        fetchReference: async () => ({
          id: 'S1',
          content: 'Approval needed',
          author: { id: BOT_ID },
        }),
      })
    );
    fake.client().emit(
      Events.MessageCreate,
      message({
        id: 'M2',
        guildId: null,
        channel: { type: ChannelType.DM },
        channelId: 'dm-1',
        flags: {
          has: (/** @type {number} */ flag) =>
            flag === MessageFlags.IsVoiceMessage,
        },
        attachments: new Map([
          [
            'a',
            {
              url: 'https://cdn.discordapp.com/a.ogg',
              contentType: 'audio/ogg',
              size: 9,
              name: 'voice.ogg',
            },
          ],
        ]),
      })
    );
    fake
      .client()
      .emit(
        Events.MessageCreate,
        message({ id: 'M3', channelId: 'elsewhere', content: 'x' })
      );
    fake
      .client()
      .emit(
        Events.MessageCreate,
        message({ id: 'M4', author: { id: BOT_ID, bot: true } })
      );
    fake.client().emit(
      Events.MessageCreate,
      message({
        id: 'M5',
        guildId: null,
        channel: { type: ChannelType.GroupDM },
      })
    );
    await tick();
    await tick();
    assert.equal(seen.messages.length, 2);
    const [first, voice] = seen.messages;
    assert.equal(first.text, 'yes K7Q2');
    assert.equal(first.mentionsBot, true);
    assert.deepEqual(first.quoted, {
      messageId: 'S1',
      text: 'Approval needed',
      fromBot: true,
    });
    assert.equal(first.sender.displayName, 'Alice');
    assert.equal(voice.chatKind, 'dm');
    assert.equal(voice.attachments[0].kind, 'voice');
  });

  it('fetches partial reactions before reporting them', async () => {
    const { fake, seen } = await setup();
    const full = {
      emoji: { name: '\u{1F44D}' },
      message: { id: 'S1', channelId: CHANNEL, guildId: 'g1' },
    };
    fake
      .client()
      .emit(
        Events.MessageReactionAdd,
        { partial: true, fetch: async () => full },
        ALICE
      );
    fake
      .client()
      .emit(Events.MessageReactionAdd, full, { id: BOT_ID, bot: true });
    await tick();
    await tick();
    assert.equal(seen.reactions.length, 1);
    assert.equal(seen.reactions[0].messageId, 'S1');
    assert.equal(seen.reactions[0].sender.platformId, ALICE.id);
  });

  it('sends with user mentions only, replies and DMs', async () => {
    const { fake, platform } = await setup();
    await platform.sendGroup({
      text: 'hi',
      mentions: [{ platformId: ALICE.id, name: 'Alice' }],
      replyTo: 'M1',
    });
    const [group] = fake.sent;
    assert.equal(group.payload.content, `hi\n<@${ALICE.id}>`);
    assert.deepEqual(group.payload.allowedMentions, {
      parse: [],
      users: [ALICE.id],
    });
    assert.equal(group.payload.reply.messageReference, 'M1');
    const dm = await platform.sendDm({ to: ALICE.id, text: 'psst' });
    assert.match(dm.messageId, /^D/);
    const reacted = await platform.react({
      chatId: CHANNEL,
      messageId: 'M1',
      emoji: '\u{1F4E8}',
    });
    assert.equal(reacted, true);
  });

  it('maps a refused DM to E_FORBIDDEN', async () => {
    const { platform } = await setup({
      dmError: Object.assign(new Error('Cannot send'), { code: 50007 }),
    });
    await assert.rejects(platform.sendDm({ to: ALICE.id, text: 'x' }), {
      code: 'E_FORBIDDEN',
    });
  });

  it("lists text channels and the channel's human members", async () => {
    const { platform } = await setup();
    const groups = await platform.listGroups();
    assert.deepEqual(groups, [{ id: CHANNEL, name: 'Home #general', size: 3 }]);
    const members = await platform.listMembers();
    assert.deepEqual(members, [
      { platformId: ALICE.id, displayName: 'Alice', admin: true },
      { platformId: BOB.id, displayName: 'Bob', admin: false },
    ]);
  });

  it('lists every member over REST, page by page, and says when Discord withholds the list', async () => {
    const { fake, platform } = await setup({ crowd: 1200 });
    const members = await platform.listMembers();
    assert.equal(members.length, 1202);
    assert.equal(fake.memberQueries.length, 2);
    assert.equal(
      fake.memberQueries[1]?.after,
      String(1_400_000_000_000_000_000n + 995n)
    );
    const refused = await setup({
      membersError: Object.assign(new Error('Missing Access'), { code: 50001 }),
    });
    await assert.rejects(refused.platform.listMembers(), {
      code: 'E_INVALID',
      message: /Server Members intent/,
    });
  });
});

describe('discord directory', () => {
  it('looks a user up by id', async () => {
    const client = /** @type {any} */ ({
      users: {
        fetch: async (/** @type {string} */ id) => ({
          id,
          username: 'alice',
          globalName: 'Alice A',
        }),
      },
    });
    const names = await describeDiscordUser(client, '7');
    assert.deepEqual(names, { displayName: 'Alice A', username: 'alice' });
  });
});
