import { createHash } from 'node:crypto';
import { readdir, rename, rm, writeFile } from 'node:fs/promises';

import { conflict, invalid, notFound } from '#core/errors.mjs';
import { isNotFound } from '#core/file-entry.mjs';
import { readTextFile } from '#core/fs.mjs';
import { randomToken } from '#core/ids.mjs';

import { ALLOWED_FETCH_MS, HOLD_MS, MAX_FETCH_HOLDS } from './constants.mjs';
import { pinDirectory } from './directory.mjs';
import { INBOX, landDrop, openCheckedPart } from './drops.mjs';
import { checkDropName } from './guard.mjs';
import { refund, rootFor, spend, usedBytes } from './roots.mjs';

/** @import { Hold, ShareState } from './types.d.ts' */
/** @import { LandingDrop } from './drops.mjs' */

/** What a hold's id looks like: its kind, then random or hashed letters. */
const HOLD_ID = /^(?:drop|fetch)-[A-Za-z0-9_-]{16,64}$/;

/**
 * Where a held drop keeps its record (`json`), the record while someone
 * decides it (`claimed`) and its bytes (`part`).
 *
 * @param {ShareState} state - The share
 * @param {string} id - The hold
 * @param {'json' | 'claimed' | 'part'} ext - Which file
 * @returns {string} The path
 */
const holdFile = (state, id, ext) =>
  state.paths.join(state.options.heldDir, `${id}.${ext}`);

/**
 * Whether a hold is over: a wait past `HOLD_MS`, or an allowed fetch past
 * its window.
 *
 * @param {Hold} hold - The hold
 * @param {number} now - The current time
 * @returns {boolean} True when it should go
 */
const expired = (hold, now) =>
  hold.allowedUntil === null
    ? now - hold.at > HOLD_MS
    : hold.allowedUntil <= now;

/**
 * A held drop's record from one of its files, or null when it is gone.
 *
 * @param {string} path - The record
 * @returns {Promise<Hold | null>} The hold
 */
const readRecord = async path => {
  try {
    const text = await readTextFile(path);
    if (text === null) {
      return null;
    }

    return JSON.parse(text);
  } catch (error) {
    if (isNotFound(error)) {
      return null;
    }

    throw error;
  }
};

/**
 * Forgets a held drop: its record, claimed or not, and its bytes.
 *
 * @param {ShareState} state - The share
 * @param {string} id - The hold
 * @returns {Promise<void>}
 */
const removeDrop = async (state, id) => {
  state.claims.delete(id);

  for (const ext of /** @type {const} */ (['part', 'json', 'claimed'])) {
    await rm(holdFile(state, id, ext), { force: true });
  }
};

/**
 * The fetches waiting or allowed, the ones that are over removed.
 *
 * @param {ShareState} state - The share
 * @returns {Hold[]} The fetch holds
 */
const currentFetches = state => {
  const now = state.clock.now();

  for (const [id, hold] of state.fetchHolds) {
    if (expired(hold, now)) {
      state.fetchHolds.delete(id);
    }
  }

  return [...state.fetchHolds.values()];
};

/**
 * Puts a claimed record back for the person to decide again, when no
 * decision of this daemon holds it: a daemon stopped mid-decision left it.
 *
 * @param {ShareState} state - The share
 * @param {string} id - The hold
 * @returns {Promise<boolean>} True when it is listed again
 */
const releaseStaleClaim = async (state, id) => {
  if (state.claims.has(id)) {
    return false;
  }

  try {
    await rename(holdFile(state, id, 'claimed'), holdFile(state, id, 'json'));

    return true;
  } catch (error) {
    if (isNotFound(error)) {
      return false;
    }

    throw error;
  }
};

/**
 * The held drops still current; the ones past `HOLD_MS` are removed on the
 * way, and a claim left by a daemon that stopped mid-decision is listed
 * again.
 *
 * @param {ShareState} state - The share
 * @returns {Promise<Hold[]>} The drops
 */
const currentDrops = async state => {
  const names = await readdir(state.options.heldDir).catch(() => []);
  /** @type {Hold[]} */
  const drops = [];

  for (const name of names) {
    const id = name.replace(/\.(?:json|claimed)$/, '');

    if (id === name || !HOLD_ID.test(id)) {
      continue;
    }

    const hold = await readRecord(
      state.paths.join(state.options.heldDir, name)
    );

    if (!hold) {
      continue;
    }

    if (expired(hold, state.clock.now())) {
      await removeDrop(state, id);
    } else if (name.endsWith('.json')) {
      drops.push(hold);
    } else {
      const released = await releaseStaleClaim(state, id);

      if (released) {
        drops.push(hold);
      }
    }
  }

  return drops;
};

/**
 * Keeps the same private directory through claim, decision and cleanup.
 *
 * @param {AsyncDisposableStack} stack - Lifetime of the operation
 * @param {ShareState} state - The share
 * @returns {Promise<ShareState>} Per-operation paths with shared locks
 */
const pinHolds = async (stack, state) => {
  const heldDir = await pinDirectory(stack, state.options.heldDir, true);
  return { ...state, options: { ...state.options, heldDir } };
};

/**
 * Every hold still current, oldest first; the ones that are over are
 * removed on the way.
 *
 * @param {ShareState} state - The share
 * @returns {Promise<Hold[]>} The holds
 */
export const listHolds = async state => {
  await using stack = new AsyncDisposableStack();
  const pinned = await pinHolds(stack, state);
  const drops = await currentDrops(pinned);

  return [...drops, ...currentFetches(pinned)].toSorted((a, b) => a.at - b.at);
};

/**
 * Holds one checked drop: the quota counts the inbox and every drop held
 * already, and the bytes count against today's budget, given back if the
 * drop can't be kept.
 *
 * @param {ShareState} state - The share
 * @param {LandingDrop} drop - The checked drop
 * @returns {Promise<Hold>} The hold
 */
const keepDrop = async (state, drop) => {
  await using stack = new AsyncDisposableStack();
  const pinned = await pinHolds(stack, state);
  const drops = await currentDrops(pinned);
  const waiting = drops.reduce((sum, hold) => sum + hold.size, 0);
  const inbox = await pinDirectory(stack, drop.root.real);
  const used = await usedBytes(pinned, inbox);

  if (used + waiting + drop.size > pinned.limits.inboxQuotaBytes) {
    throw conflict(`root ${drop.root.name} is over its quota`);
  }

  spend(pinned, drop.size);

  /** @type {Hold} */
  const hold = {
    id: `drop-${randomToken(12)}`,
    kind: 'drop',
    root: drop.root.name,
    path: drop.name,
    size: drop.size,
    sha256: drop.sha256,
    mtime: null,
    at: pinned.clock.now(),
    allowedUntil: null,
  };

  try {
    await rename(drop.part, holdFile(pinned, hold.id, 'part'));
    await writeFile(holdFile(pinned, hold.id, 'json'), JSON.stringify(hold), {
      flag: 'wx',
      mode: 0o600,
    });
  } catch (error) {
    refund(pinned, drop.size);
    await removeDrop(pinned, hold.id);

    throw error;
  }

  return hold;
};

/**
 * Holds a checked drop for the person on the node instead of landing it.
 * Its bytes count against the daily budget now, and against the inbox quota
 * until it lands or goes, so held drops cannot fill the node's disk. Drops
 * are held one at a time, so two can't pass the quota together.
 *
 * @param {ShareState} state - The share
 * @param {LandingDrop} drop - The staged part, the inbox root, the wanted
 * name, and the size and sha256 it must have
 * @returns {Promise<Record<string, unknown>>} What the primary is told: the
 * drop waits on the node
 */
export const holdDrop = async (state, drop) => {
  const source = await openCheckedPart(drop.part, drop);

  await source.close();

  await state.holding.run('hold', () => keepDrop(state, drop));
  await state.onHold?.();

  return {
    root: drop.root.name,
    name: drop.name,
    size: drop.size,
    sha256: drop.sha256,
    marked: false,
    held: true,
  };
};

/**
 * The id of the hold for a fetch of one file: the same file asked again
 * finds the same hold.
 *
 * @param {string} root - The root
 * @param {string} rel - The file's path in it
 * @returns {string} The id
 */
const fetchHoldId = (root, rel) =>
  `fetch-${createHash('sha256').update(`${root}\0${rel}`).digest('hex').slice(0, 32)}`;

/**
 * Lets a fetch from a `read` root go on only once the person on the node
 * allowed it, and only while the file is as it was when they did. Otherwise
 * it records what was asked, for them to see, and refuses. The record lives
 * in the daemon's memory, never in a file something else could write.
 *
 * @param {ShareState} state - The share
 * @param {{ root: string, rel: string, size: number, mtime: number }} file
 * - The file, its size and mtime
 * @returns {Promise<void>}
 * @throws {VespiaryError} E_CONFLICT while it waits
 */
export const requireAllowedFetch = async (state, file) => {
  const id = fetchHoldId(file.root, file.rel);
  const hold = state.fetchHolds.get(id);
  const now = state.clock.now();
  const same = hold?.size === file.size && hold.mtime === file.mtime;

  if (same && hold.allowedUntil !== null && hold.allowedUntil > now) {
    return;
  }

  if (!same || hold.allowedUntil !== null) {
    currentFetches(state);

    if (!state.fetchHolds.has(id) && state.fetchHolds.size >= MAX_FETCH_HOLDS) {
      const oldest = [...state.fetchHolds.values()]
        .filter(entry => entry.allowedUntil === null)
        .toSorted((a, b) => a.at - b.at)[0];

      if (oldest) {
        state.fetchHolds.delete(oldest.id);
      }
    }

    state.fetchHolds.set(id, {
      id,
      kind: 'fetch',
      root: file.root,
      path: file.rel,
      size: file.size,
      sha256: null,
      mtime: file.mtime,
      at: now,
      allowedUntil: null,
    });
    await state.onHold?.();
  }

  throw conflict(
    `${file.root}:${file.rel} waits for someone on this node to allow it`,
    { hold: id }
  );
};

/**
 * Takes a held drop for one decision: its record is renamed, which only one
 * caller can do, so two decisions never act on the same drop.
 *
 * @param {ShareState} state - The share
 * @param {string} id - The hold
 * @returns {Promise<Hold>} The hold, now claimed
 * @throws {VespiaryError} E_NOT_FOUND when it is gone, decided or expired
 */
const claimDrop = async (state, id) => {
  const claimed = holdFile(state, id, 'claimed');

  if (state.claims.has(id)) {
    throw notFound(`no hold ${id} on this node`);
  }

  try {
    // Marked first: a listing between the rename and the mark would take
    // the claim for a stale one.
    state.claims.add(id);
    await rename(holdFile(state, id, 'json'), claimed);
  } catch (error) {
    state.claims.delete(id);

    if (isNotFound(error)) {
      throw notFound(`no hold ${id} on this node`);
    }

    throw error;
  }

  const hold = await readRecord(claimed);

  if (!hold || expired(hold, state.clock.now())) {
    await removeDrop(state, id);

    throw notFound(`no hold ${id} on this node: it expired`);
  }

  return hold;
};

/**
 * Takes a fetch hold for one decision.
 *
 * @param {ShareState} state - The share
 * @param {string} id - The hold
 * @returns {Hold} The hold, no longer listed
 * @throws {VespiaryError} E_NOT_FOUND when it is gone or expired
 */
const claimFetch = (state, id) => {
  const hold = state.fetchHolds.get(id);

  state.fetchHolds.delete(id);

  if (!hold || expired(hold, state.clock.now())) {
    throw notFound(`no hold ${id} on this node`);
  }

  return hold;
};

/**
 * Lands a claimed drop; one that fails is put back for another try.
 *
 * @param {ShareState} state - The share
 * @param {Hold} hold - The claimed drop
 * @returns {Promise<Record<string, unknown>>} The drop as it landed
 */
const landHeld = async (state, hold) => {
  try {
    const root = await rootFor(state, hold.root, INBOX);
    const name = checkDropName(hold.path, state.deny, state.platform);
    const landed = await landDrop(state, {
      part: holdFile(state, hold.id, 'part'),
      root,
      name,
      size: hold.size,
      sha256: /** @type {string} */ (hold.sha256),
      spent: true,
    });

    await removeDrop(state, hold.id);

    return { id: hold.id, kind: 'drop', ...landed };
  } catch (error) {
    await rename(
      holdFile(state, hold.id, 'claimed'),
      holdFile(state, hold.id, 'json')
    ).catch(() => {});
    state.claims.delete(hold.id);

    throw error;
  }
};

/**
 * What the person on the node accepts: a held drop lands in its inbox, a
 * fetch is allowed for `ALLOWED_FETCH_MS`, long enough for an approval on
 * the primary to be decided.
 *
 * @param {ShareState} state - The share
 * @param {string} id - The hold
 * @returns {Promise<Record<string, unknown>>} The drop as it landed, or the
 * allowed fetch
 */
export const acceptHold = async (state, id) => {
  if (!HOLD_ID.test(id)) {
    throw invalid('not a hold id');
  }

  if (id.startsWith('fetch-')) {
    const hold = claimFetch(state, id);
    const allowed = {
      ...hold,
      allowedUntil: state.clock.now() + ALLOWED_FETCH_MS,
    };

    state.fetchHolds.set(id, allowed);

    return allowed;
  }

  await using stack = new AsyncDisposableStack();
  const pinned = await pinHolds(stack, state);
  const hold = await claimDrop(pinned, id);
  const landed = await landHeld(pinned, hold);

  return landed;
};

/**
 * What the person on the node turns down: a held drop is deleted, a fetch
 * stays refused until it is asked again.
 *
 * @param {ShareState} state - The share
 * @param {string} id - The hold
 * @returns {Promise<Hold>} The hold that went
 */
export const rejectHold = async (state, id) => {
  if (!HOLD_ID.test(id)) {
    throw invalid('not a hold id');
  }

  if (id.startsWith('fetch-')) {
    return claimFetch(state, id);
  }

  await using stack = new AsyncDisposableStack();
  const pinned = await pinHolds(stack, state);
  const hold = await claimDrop(pinned, id);

  await removeDrop(pinned, id);

  return hold;
};
