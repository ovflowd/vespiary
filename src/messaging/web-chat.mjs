import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';

import { DAY_MS } from '#core/constants.mjs';
import { cleanupWaits } from '#janitor/empty-store.mjs';
import { listensTo, may } from '#services/permissions.mjs';

import { discardFile } from './attachments.mjs';
import { WEB_CHANNEL_ID, WEB_UPLOAD_PENDING_MS } from './constants.mjs';
import { webChatId } from './platforms/web.mjs';

/** @import { Paths } from '#core/types.d.ts' */
/** @import { Person, Services, WebChatUpload } from '#services/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/**
 * @import {
 *   ChannelConfig,
 *   MessagingSettings,
 *   PlatformAttachment,
 *   PlatformMessage,
 * } from './types.d.ts'
 */

/**
 * The dashboard chat as a channel: private messages and commands, no group,
 * no secrets. No setting lists it, so it cannot be removed or renamed.
 *
 * @type {ChannelConfig}
 */
const WEB_CHANNEL = Object.freeze({
  id: WEB_CHANNEL_ID,
  platform: /** @type {any} */ ('web'),
  enabled: true,
  label: 'Dashboard chat',
  group: null,
  progress: true,
  commands: true,
  dm: true,
  secrets: {},
  options: {},
});

/**
 * Whether a person can use their dashboard thread.
 *
 * @param {Person} person - The person
 * @returns {boolean} Whether the thread is accessible
 */
export const canUseWebChat = person =>
  listensTo(person, { chatKind: 'dm', channelId: WEB_CHANNEL_ID }) &&
  (may(person, 'ask') || may(person, 'request'));

/**
 * Whether a configured channel took the dashboard chat's id: one saved before
 * the chat existed. That channel keeps running, and the chat stays off until
 * it is renamed.
 *
 * @param {MessagingSettings} messaging - The messaging settings
 * @returns {boolean} True when one did
 */
export const webIdTaken = messaging =>
  messaging.channels.some(channel => channel.id === WEB_CHANNEL_ID);

/**
 * Whether the dashboard chat runs: turned on, and its id free.
 *
 * @param {MessagingSettings} messaging - The messaging settings
 * @returns {boolean} True when it runs
 */
export const webChatOn = messaging =>
  messaging.web.enabled && !webIdTaken(messaging);

/**
 * The channels to run: the configured ones, and the dashboard chat while it
 * is on.
 *
 * @param {MessagingSettings} messaging - The messaging settings
 * @returns {ChannelConfig[]} The channels
 */
export const channelsWithWeb = messaging =>
  webChatOn(messaging)
    ? [...messaging.channels, WEB_CHANNEL]
    : messaging.channels;

/**
 * Where the dashboard chat keeps uploads: with the other chat attachments,
 * so the orchestrator reads them from the same place.
 *
 * @param {Paths} paths - The daemon's paths
 * @returns {string} The folder
 */
export const webUploadDir = paths => join(paths.files, 'web');

/**
 * An upload as an attachment the router takes as it is: checked and stored
 * already, so it is neither downloaded nor stored twice.
 *
 * @param {WebChatUpload} upload - The upload
 * @returns {PlatformAttachment} The attachment
 */
const attachmentOf = upload => ({
  kind: upload.kind,
  mime: upload.mime,
  size: upload.size,
  name: upload.original,
  /**
   * Reads the stored file.
   *
   * @returns {Promise<Buffer>} Its content
   */
  download: () => readFile(upload.path),
  stored: {
    kind: upload.kind,
    mime: upload.mime,
    size: upload.size,
    name: upload.path.split('/').at(-1) ?? upload.id,
    path: upload.path,
    original: upload.original,
  },
});

/**
 * The message the router gets for what a person sent from the dashboard,
 * built here from the session and nothing the browser said besides the
 * text: who sent it, the chat and the files come from the server.
 *
 * @param {{ person: Person, messageId: number, text: string, uploads: WebChatUpload[], at: number }}
 * sent - Who, which stored message, what, and when
 * @returns {PlatformMessage} The message
 */
export const inboundOf = ({ person, messageId, text, uploads, at }) => ({
  chatKind: 'dm',
  chatId: webChatId(person.id),
  messageId: String(messageId),
  sender: { platformId: person.id, displayName: person.name },
  text,
  attachments: uploads.map(attachmentOf),
  forwarded: [],
  quoted: null,
  mentionsBot: false,
  at,
});

/**
 * Whether a file was last written before a time; a file gone meanwhile was
 * not.
 *
 * @param {string} path - The file
 * @param {number} before - The time
 * @returns {Promise<boolean>} True when it is older
 */
const olderThan = async (path, before) => {
  try {
    const info = await stat(path);

    return info.mtimeMs < before;
  } catch {
    return false;
  }
};

/**
 * Deletes the files in the upload folder that no upload row knows, such as
 * those of a removed person. A file written within the hour may be an upload
 * whose row is still being added, so it stays.
 *
 * @param {Services} services - The transcript
 * @param {string} dir - The upload folder
 * @param {number} before - Files written after this stay
 * @returns {Promise<number>} How many it deleted
 */
const dropOrphans = async (services, dir, before) => {
  /** @type {string[]} */
  let names;

  try {
    names = await readdir(dir);
  } catch {
    return 0;
  }

  const known = await services.webChat.uploadPaths();
  let dropped = 0;

  for (const path of names.map(name => join(dir, name))) {
    const old = await olderThan(path, before);

    if (old && !known.has(path)) {
      await discardFile(path);
      dropped += 1;
    }
  }

  return dropped;
};

/**
 * Forgets old dashboard chat: messages past the retention, uploads nobody
 * sent within the hour, and files left behind, unless somebody still has to say
 * whether this is the right database.
 *
 * @param {Pick<ModuleContext, 'services' | 'paths' | 'clock' | 'log' | 'nodeId' | 'config'>} deps
 * - Transcript, paths, clock, logger and the node
 * @param {MessagingSettings} messaging - The retention
 * @returns {Promise<void>}
 */
export const pruneWebChat = async (deps, messaging) => {
  const { services, paths, clock, log } = deps;
  const now = clock.now();
  const pendingBefore = now - WEB_UPLOAD_PENDING_MS;
  const files = await services.webChat.prune({
    before: now - messaging.web.retentionDays * DAY_MS,
    pendingBefore,
  });

  for (const path of files) {
    await discardFile(path);
  }

  const waits = await cleanupWaits(deps);
  let orphans = 0;
  if (!waits) {
    orphans = await dropOrphans(services, webUploadDir(paths), pendingBefore);
  }

  if (files.length + orphans > 0) {
    log.debug(
      { files: files.length, orphans },
      'old dashboard chat files deleted'
    );
  }
};
