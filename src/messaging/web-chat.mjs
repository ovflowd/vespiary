import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { writtenFor } from '#core/atomic-write.mjs';
import { DAY_MS } from '#core/constants.mjs';
import { isNotFound } from '#core/file-entry.mjs';
import { cleanupWaits } from '#janitor/empty-store.mjs';
import { listensTo, may } from '#services/permissions.mjs';

import { discardFile } from './attachments.mjs';
import {
  STUCK_FILES,
  UNKNOWN_UPLOADS_NAMESPACE,
  WEB_CHANNEL_ID,
  WEB_UPLOAD_PENDING_MS,
} from './constants.mjs';
import { webChatId } from './platforms/web.mjs';

/** @import { Paths } from '#core/types.d.ts' */
/** @import { Person, WebChatUpload } from '#services/types.d.ts' */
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
 * Deletes files, also the rest when one of them cannot be deleted.
 *
 * @param {string[]} paths - The files
 * @returns {Promise<void>}
 * @throws The last failure
 */
const discardAll = async paths => {
  /** @type {{ error: unknown } | null} */
  let failed = null;

  for (const path of paths) {
    try {
      await discardFile(path);
    } catch (error) {
      failed = { error };
    }
  }

  if (failed) {
    throw failed.error;
  }
};

/**
 * What is in this node's upload folder.
 *
 * @param {string} dir - The upload folder
 * @returns {Promise<string[]>} The names, none without the folder
 */
const uploadNames = async dir => {
  try {
    return await readdir(dir);
  } catch (error) {
    if (isNotFound(error)) {
      return [];
    }

    throw error;
  }
};

/**
 * Raises one alert while this node cannot delete files that have to go: a pass
 * runs every minute, and whoever removed a person takes their files for gone.
 *
 * @param {Pick<ModuleContext, 'services' | 'nodeId' | 'log'>} deps - Event log,
 * node and logger
 * @param {string} dir - The upload folder
 * @param {unknown} error - Why the last one stayed
 * @returns {Promise<void>}
 */
const reportStuck = async ({ services, nodeId, log }, dir, error) => {
  const about = { kind: STUCK_FILES, node: nodeId };
  const open = await services.eventsLog.hasOpenAlert(about);

  if (open) {
    return;
  }

  // The page shortens ids, so a file's name would be wrong there. The log has it.
  const text = `Vespiary cannot delete files from the dashboard chat on this node that have to go, such as those of a removed person. Let its user write to ${dir}, or delete the files that the log names by hand. Vespiary tries again every minute.`;
  log.error({ err: error }, text);
  await services.eventsLog.append('alert', {
    subject: { kind: 'node', id: nodeId },
    data: { ...about, level: 'error', text },
  });
};

/**
 * Deletes the files on this node whose upload was deleted: one of a removed
 * person, one nobody sent, or one past the retention. Whoever deleted the
 * upload may have stopped before its file, or be another node, and a file
 * whose person was removed during the upload is written after that.
 *
 * @param {Pick<ModuleContext, 'services' | 'paths' | 'log' | 'nodeId'>} deps
 * - Transcript, event log, paths, logger and the node
 * @returns {Promise<void>}
 */
export const dropDeletedUploads = async deps => {
  const { services, paths, log, nodeId } = deps;
  const dir = webUploadDir(paths);
  const names = await uploadNames(dir);
  const deleted = await services.webChat.deletedUploads(names.map(writtenFor));
  const gone = names.filter(name => deleted.has(writtenFor(name)));

  try {
    await discardAll(gone.map(name => join(dir, name)));
  } catch (error) {
    await reportStuck(deps, dir, error);

    return;
  }

  await services.eventsLog.endAlerts(
    { kind: STUCK_FILES, node: nodeId },
    'The files were deleted'
  );

  if (gone.length > 0) {
    log.debug({ files: gone.length }, 'files of deleted uploads deleted');
  }
};

/**
 * Deletes the files on this node that the database never heard of, once it has
 * not known them for as long as the chat keeps files. After the restore of an
 * older backup those are the newer files, and somebody may still go back to the
 * database that knows them. A file's own age does not count: the other database
 * may keep files for longer. None go while somebody has to say whether this is
 * the right database, or while a newer version's retention cannot be read here.
 *
 * @param {Pick<ModuleContext, 'services' | 'paths' | 'clock' | 'log' | 'nodeId' | 'config'>} deps
 * - Transcript, settings, paths, clock, logger and the node
 * @returns {Promise<void>}
 */
export const dropUnknownUploads = async deps => {
  const { services, paths, clock, log, nodeId } = deps;
  const { value, unreadable } = await services.settings.entry('messaging');
  const waits = await cleanupWaits(deps);

  if (unreadable || waits) {
    return;
  }

  const now = clock.now();
  const before = now - value.web.retentionDays * DAY_MS;
  const dir = webUploadDir(paths);
  const names = await uploadNames(dir);
  const known = await services.webChat.uploadPaths();
  const unknown = names.filter(name => !known.has(join(dir, writtenFor(name))));
  const noted = await services.kv.get(UNKNOWN_UPLOADS_NAMESPACE, nodeId);
  /** @type {Record<string, number>} */
  const seen = noted ?? {};
  const since = Object.fromEntries(
    unknown.map(name => [name, seen[name] ?? now])
  );
  const old = unknown.filter(name => since[name] <= before);

  if (JSON.stringify(since) !== JSON.stringify(seen)) {
    await services.kv.set(UNKNOWN_UPLOADS_NAMESPACE, nodeId, since);
  }

  await discardAll(old.map(name => join(dir, name)));

  if (old.length > 0) {
    log.debug({ files: old.length }, 'unknown dashboard chat files deleted');
  }
};

/**
 * Forgets old dashboard chat: messages past the retention, and uploads nobody
 * sent within the hour, with their files.
 *
 * @param {Pick<ModuleContext, 'services' | 'clock' | 'log'>} deps - Transcript,
 * clock and logger
 * @param {MessagingSettings} messaging - The retention
 * @returns {Promise<void>}
 */
export const pruneWebChat = async ({ services, clock, log }, messaging) => {
  const now = clock.now();
  const files = await services.webChat.prune({
    before: now - messaging.web.retentionDays * DAY_MS,
    pendingBefore: now - WEB_UPLOAD_PENDING_MS,
  });

  await discardAll(files);

  if (files.length > 0) {
    log.debug({ files: files.length }, 'old dashboard chat files deleted');
  }
};
