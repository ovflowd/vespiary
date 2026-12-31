import { lstat, readdir, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

import { actorName } from '#core/actors.mjs';
import { conflict, hasErrorCode, notFound } from '#core/errors.mjs';
import { randomToken } from '#core/ids.mjs';
import { every, stopTimers } from '#core/schedule.mjs';
import { cleanupWaits } from '#janitor/empty-store.mjs';

import { STALE_AFTER_MS } from '../constants.mjs';
import { getTunnelHub } from '../tunnel/hub.mjs';
import { DELIVER_EVERY_MS, FILES_QUEUE_NS, QUEUE_MS } from './constants.mjs';
import { pinDirectory } from './directory.mjs';
import {
  personRemoved,
  requesterAllowed,
  requesterGone,
} from './requester.mjs';
import { keepStaged, queuedFile } from './transfer.mjs';

/** @import { NodeInfo } from '#services/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { QueuedDrop, Requester } from './types.d.ts' */

/** What a queued drop's id looks like. */
const QUEUE_ID = /^[A-Za-z0-9_-]{16}$/;

/**
 * How long a drop being sent can't be cancelled: past this, its member
 * stopped before it finished (a restart) and sends it again.
 */
const SENDING_MS = 10 * 60_000;

/**
 * How old a queued file with no queue entry must be before it goes: a
 * member that stopped between keeping the bytes and queueing the drop left
 * it, while a drop being queued right now has its entry within moments. It
 * does not wait longer for somebody to go back from a restored backup: where
 * the file goes was only in the entry, and a cancelled drop must not come back.
 */
const ORPHAN_MS = 60 * 60_000;

/**
 * @typedef {(entry: QueuedDrop) => Promise<Record<string, unknown>>}
 * DeliverDrop - Sends a queued drop to its node, as an ordinary drop
 */

/**
 * Whether a node is a satellite whose tunnel is down: asleep or offline, so
 * a drop for it can wait. This node and other members are never asleep. On
 * a member, a satellite may hold its tunnel to another member: it is asleep
 * only once it stopped heartbeating too.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {NodeInfo} node - The node
 * @returns {boolean} True when it is away
 */
export const asleep = (ctx, node) => {
  if (
    node.id === ctx.nodeId ||
    node.role !== 'satellite' ||
    getTunnelHub(ctx)?.connected(node.id)
  ) {
    return false;
  }

  return (
    ctx.config.cluster.mode !== 'member' ||
    ctx.clock.now() - node.lastSeenAt > STALE_AFTER_MS
  );
};

/**
 * Keeps an approved drop for a node that is away, until its tunnel is back
 * or `QUEUE_MS` passes. The staged bytes move aside, so the content sent
 * later is the content approved now. They stay on this member's disk, so
 * only this member sends it.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {NodeInfo} node - The node
 * @param {{ root: string, name: string, sha256: string, by: Requester, uploader?: string | null }}
 * drop - The inbox, the name, the staged file's sha256, who asked and who sent
 * the file in the dashboard chat
 * @returns {Promise<QueuedDrop & { queued: true }>} The queued drop
 */
export const enqueueDrop = async (ctx, node, drop) => {
  const id = randomToken(12);
  const kept = await keepStaged(ctx, { sha256: drop.sha256, id });
  const now = ctx.clock.now();
  /** @type {QueuedDrop} */
  const entry = {
    id,
    node: node.id,
    root: drop.root,
    name: drop.name,
    size: kept.size,
    sha256: drop.sha256,
    by: drop.by,
    uploader: drop.uploader ?? null,
    member: ctx.nodeId,
    queuedAt: now,
    expiresAt: now + QUEUE_MS,
    sendingAt: null,
  };

  await ctx.services.kv.set(FILES_QUEUE_NS, id, entry);

  return { ...entry, queued: true };
};

/**
 * The drops waiting for their node, oldest first.
 *
 * @param {Pick<ModuleContext, 'services'>} ctx - The module context
 * @param {string} [nodeId] - Only this node's
 * @returns {Promise<QueuedDrop[]>} The drops
 */
export const listQueued = async (ctx, nodeId) => {
  const ids = await ctx.services.kv.keys(FILES_QUEUE_NS);
  /** @type {QueuedDrop[]} */
  const drops = [];

  for (const id of ids) {
    /** @type {QueuedDrop | undefined} */
    const entry = await ctx.services.kv.get(FILES_QUEUE_NS, id);

    if (entry && (!nodeId || entry.node === nodeId)) {
      drops.push(entry);
    }
  }

  return drops.toSorted((a, b) => a.queuedAt - b.queuedAt);
};

/**
 * Forgets a queued drop and its bytes. The bytes are on the member that
 * queued it; another member only forgets the entry.
 *
 * @param {Pick<ModuleContext, 'services' | 'paths'>} ctx - The module context
 * @param {QueuedDrop} entry - The queued drop, as last read
 * @returns {Promise<boolean>} False when it changed meanwhile and stays
 */
const removeQueued = async (ctx, entry) => {
  const removed = await ctx.services.kv.compareAndSet(
    FILES_QUEUE_NS,
    entry.id,
    entry,
    undefined
  );

  if (removed) {
    const file = queuedFile(ctx, entry.id);
    await using stack = new AsyncDisposableStack();
    const dir = await pinDirectory(stack, dirname(file), true);
    await rm(join(dir, basename(file)), { force: true });
  }

  return removed;
};

/**
 * Cancels a drop that waits for its node. One its member is sending can't
 * be cancelled: it may have landed already.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {string} nodeId - The node
 * @param {string} id - The queued drop
 * @returns {Promise<QueuedDrop>} The drop that went
 */
export const cancelQueued = async (ctx, nodeId, id) => {
  if (!QUEUE_ID.test(id)) {
    throw notFound(`no queued drop ${id} for this node`);
  }

  /** @type {QueuedDrop | undefined} */
  const entry = await ctx.services.kv.get(FILES_QUEUE_NS, id);

  if (!entry || entry.node !== nodeId) {
    throw notFound(`no queued drop ${id} for this node`);
  }

  const sending =
    entry.sendingAt !== null && ctx.clock.now() - entry.sendingAt < SENDING_MS;

  if (sending) {
    throw conflict(`${entry.name} is already being delivered`);
  }

  const removed = await removeQueued(ctx, entry);

  if (!removed) {
    throw conflict(`${entry.name} is already being delivered`);
  }

  return entry;
};

/**
 * Records what became of a queued drop, as the person or orchestrator who
 * asked for it.
 *
 * @param {Pick<ModuleContext, 'services'>} ctx - The module context
 * @param {QueuedDrop} entry - The drop
 * @param {Record<string, unknown>} data - What to keep
 * @returns {Promise<void>}
 */
const auditDelivery = async (ctx, entry, data) => {
  await ctx.services.audit.record({
    actor: entry.by.actor,
    actorPersonId: entry.by.personId,
    tokenId: entry.by.tokenId,
    via: entry.by.via,
    action: 'node.files.put',
    target: entry.node,
    data: { queued: entry.id, root: entry.root, ...data },
  });
};

/**
 * What became of the drops that were sent but not yet forgotten and audited,
 * because the database went away right after. A restart forgets it.
 *
 * @type {Map<string, { entry: QueuedDrop, outcome: Record<string, unknown> }>}
 */
const outcomes = new Map();

/**
 * Forgets a drop that was sent, audited.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {QueuedDrop} entry - The drop, as last read
 * @param {Record<string, unknown>} outcome - What became of it
 * @returns {Promise<void>}
 */
const settleSent = async (ctx, entry, outcome) => {
  outcomes.set(entry.id, { entry, outcome });
  await removeQueued(ctx, entry);
  await auditDelivery(ctx, entry, outcome);
  outcomes.delete(entry.id);
};

/**
 * Sends a drop this member claimed. A node that went away again keeps it
 * queued; any other failure ends it, audited with its error.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {QueuedDrop} sending - The drop, marked as being sent
 * @param {DeliverDrop} deliver - Sends it
 * @returns {Promise<void>}
 */
const send = async (ctx, sending, deliver) => {
  /** @type {Record<string, unknown>} */
  let outcome;

  try {
    outcome = await deliver(sending);
  } catch (error) {
    if (hasErrorCode(error, 'E_UNAVAILABLE')) {
      await ctx.services.kv.compareAndSet(FILES_QUEUE_NS, sending.id, sending, {
        ...sending,
        sendingAt: null,
      });

      return;
    }

    outcome = {
      name: sending.name,
      error: /** @type {Error} */ (error).message,
    };
  }

  await settleSent(ctx, sending, outcome);
};

/**
 * Forgets a drop that will not be sent, audited.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {QueuedDrop} entry - The drop
 * @param {string} [error] - Why, when not for its requester
 * @returns {Promise<void>}
 */
const refuseQueued = async (
  ctx,
  entry,
  error = `Requester may no longer drop files: ${actorName(entry.by.actor)}`
) => {
  const removed = await removeQueued(ctx, entry);

  if (removed) {
    await auditDelivery(ctx, entry, { name: entry.name, error });
  }
};

/**
 * Sends one queued drop whose node is back, if whoever asked still may:
 * marked as being sent first, so a cancel meanwhile is refused rather than
 * told it worked.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {QueuedDrop} entry - The drop
 * @param {DeliverDrop} deliver - Sends it
 * @returns {Promise<void>}
 */
const deliverOne = async (ctx, entry, deliver) => {
  const allowed = await requesterAllowed(ctx, entry.by);

  if (!allowed) {
    await refuseQueued(ctx, entry);

    return;
  }

  const sending = { ...entry, sendingAt: ctx.clock.now() };
  const claimed = await ctx.services.kv.compareAndSet(
    FILES_QUEUE_NS,
    entry.id,
    entry,
    sending
  );

  if (claimed) {
    await send(ctx, sending, deliver);
  }
};

/**
 * Removes the queued files on this member's disk that no queued drop names
 * any more, once they are older than `ORPHAN_MS`. They stay while somebody has
 * to say whether this is the right database.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {QueuedDrop[]} drops - Every queued drop
 * @returns {Promise<void>}
 */
const removeOrphans = async (ctx, drops) => {
  const waits = await cleanupWaits(ctx);
  if (waits) {
    return;
  }

  await using stack = new AsyncDisposableStack();
  const dir = await pinDirectory(stack, dirname(queuedFile(ctx, 'x'))).catch(
    () => null
  );
  if (!dir) {
    return;
  }
  const names = await readdir(dir).catch(() => []);
  const queued = new Set(drops.map(entry => entry.id));

  for (const name of names) {
    if (queued.has(name)) {
      continue;
    }

    const info = await lstat(join(dir, name)).catch(() => null);

    if (info?.isFile() && ctx.clock.now() - info.mtimeMs > ORPHAN_MS) {
      await rm(join(dir, name), { force: true });
    }
  }
};

/**
 * Whether the member that queued a drop left the cluster: no longer a
 * node at all, so nobody else would ever expire its drops.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {string} memberId - The member
 * @returns {Promise<boolean>} True when it is gone
 */
const memberGone = async (ctx, memberId) => {
  try {
    await ctx.services.nodes.get(memberId);

    return false;
  } catch (error) {
    if (hasErrorCode(error, 'E_NOT_FOUND')) {
      return true;
    }

    throw error;
  }
};

/**
 * Forgets a drop past `QUEUE_MS`, audited.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {QueuedDrop} entry - The drop
 * @returns {Promise<void>}
 */
const expireQueued = (ctx, entry) =>
  refuseQueued(ctx, entry, 'expired while the node was away');

/**
 * One pass over this member's queue: drops past `QUEUE_MS` go, and those whose
 * requester is gone or whose file came from somebody who was removed; drops
 * whose node holds a tunnel to this member are sent. Another member's drops are
 * left to it, as their bytes are on its disk, unless that member left the
 * cluster: then any member expires them once they are past `QUEUE_MS`.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {DeliverDrop} deliver - Sends a drop
 * @param {(nodeId: string) => boolean} [connected] - Whether a node's
 * tunnel is up on this member
 * @returns {Promise<void>}
 */
export const deliverQueued = async (
  ctx,
  deliver,
  connected = nodeId => Boolean(getTunnelHub(ctx)?.connected(nodeId))
) => {
  const drops = await listQueued(ctx);

  // Those whose removal was saved, although it did not look like it.
  for (const { entry, outcome } of outcomes.values()) {
    if (
      entry.member === ctx.nodeId &&
      !drops.some(({ id }) => id === entry.id)
    ) {
      await settleSent(ctx, entry, outcome);
    }
  }

  await removeOrphans(ctx, drops);

  for (const entry of drops) {
    const expired = entry.expiresAt <= ctx.clock.now();

    if (entry.member !== ctx.nodeId) {
      if (expired) {
        const gone = await memberGone(ctx, entry.member);

        if (gone) {
          await expireQueued(ctx, entry);
        }
      }

      continue;
    }

    const sent = outcomes.get(entry.id);

    if (sent) {
      await settleSent(ctx, entry, sent.outcome);

      continue;
    }

    if (expired) {
      await expireQueued(ctx, entry);

      continue;
    }

    const gone = await requesterGone(ctx, entry.by);
    const theirs = await personRemoved(ctx, entry.uploader);

    if (theirs) {
      await refuseQueued(ctx, entry, 'Whoever sent the file was removed');
    } else if (gone) {
      await refuseQueued(ctx, entry);
    } else if (connected(entry.node)) {
      await deliverOne(ctx, entry, deliver);
    }
  }
};

/**
 * Sends queued drops once their node is back, every `DELIVER_EVERY_MS`.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {DeliverDrop} deliver - Sends a drop
 * @param {number} [intervalMs] - How often to look
 * @returns {{ start(): void, stop(): Promise<void> }} The worker
 */
export const createDropDelivery = (
  ctx,
  deliver,
  intervalMs = DELIVER_EVERY_MS
) => {
  /** @type {ReturnType<typeof every> | undefined} */
  let timer;

  return {
    /**
     * Starts looking.
     *
     * @returns {void}
     */
    start() {
      timer = every(
        intervalMs,
        () => deliverQueued(ctx, deliver),
        error => ctx.log.warn({ err: error }, 'queued drops not delivered')
      );
    },

    /**
     * Stops looking, once the delivery under way ended.
     *
     * @returns {Promise<void>}
     */
    async stop() {
      await stopTimers([timer]);
      timer = undefined;
    },
  };
};
