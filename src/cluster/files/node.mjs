import { homedir } from 'node:os';
import { join } from 'node:path';

import { sqliteFiles } from '#store/sqlite-files.mjs';

import { FILE_LIMITS } from './constants.mjs';
import { createFileHolds, createFileShare, shareState } from './share.mjs';

/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { FileHolds, FileShare, FilesConfig } from './types.d.ts' */

/** @typedef {Pick<ModuleContext, 'config' | 'services' | 'paths' | 'nodeId' | 'clock' | 'log'>} ShareContext */

/** @type {WeakMap<ModuleContext['config'], { share: FileShare, holds: FileHolds }>} */
const shares = new WeakMap();

/** @type {FilesConfig} */
const NOTHING_SHARED = Object.freeze({
  roots: [],
  deny: [],
  limits: { ...FILE_LIMITS },
});

/**
 * What no root may hold or lead into: the Vespiary home, the config file,
 * a SQLite store kept outside the home, whose files only SQLite may open
 * in the daemon (a descriptor of the share's on one would drop its locks),
 * and where Claude Code and Codex keep their sessions, the orchestrator's
 * with the private chats it read.
 *
 * @param {Pick<ModuleContext, 'config' | 'paths'>} ctx - The node's config
 * and paths
 * @returns {string[]} The paths
 */
export const protectedPathsOf = ctx => {
  const { store, configFile } = ctx.config;

  return [
    ctx.paths.home,
    configFile,
    ...(store.driver === 'sqlite' ? sqliteFiles(store.url) : []),
    join(homedir(), '.claude', 'projects'),
    join(homedir(), '.codex', 'sessions'),
  ].filter(Boolean);
};

/**
 * This node's file share and its holds, one per daemon so its daily budget
 * and finished drops outlive a single call. It serves only what the node's
 * own config names, and only while the store says the node has `files`.
 *
 * @param {ShareContext} ctx - The node's module context
 * @returns {{ share: FileShare, holds: FileHolds }} The tunnel handlers and
 * the holds
 */
const nodeShare = ctx => {
  const known = shares.get(ctx.config);

  if (known) {
    return known;
  }

  const options = {
    config: ctx.config.files ?? NOTHING_SHARED,
    home: homedir(),
    stagingDir: join(ctx.paths.files, 'staging', 'drops'),
    heldDir: join(ctx.paths.files, 'staging', 'held'),
    auditFile: join(ctx.paths.logs, 'files-audit.jsonl'),
    protectedPaths: protectedPathsOf(ctx),
    clock: ctx.clock,
    log: ctx.log,

    /**
     * Whether an admin switched `files` on for this node, as the store (or
     * the satellite's mirror of the primary) says.
     *
     * @returns {Promise<boolean>} True when it is on
     */
    async enabled() {
      const self = await ctx.services.nodes.get(ctx.nodeId);

      return self.capabilities.includes('files');
    },
  };
  const state = shareState(options);
  /** The primary audits its end. Only this node knows what waits here. */
  state.onHold = async () => {
    try {
      await ctx.services.eventsLog.changed('node');
    } catch (error) {
      // The file is already held, even if the notification fails.
      ctx.log.warn({ err: error }, 'could not signal a waiting file');
    }
  };
  const made = {
    share: createFileShare(options, state),
    holds: createFileHolds(state),
  };

  shares.set(ctx.config, made);

  return made;
};

/**
 * This node's file share: the handlers its primary calls over the tunnel.
 *
 * @param {ShareContext} ctx - The node's module context
 * @returns {FileShare} The share's handlers
 */
export const nodeFileShare = ctx => nodeShare(ctx).share;

/**
 * The drops and fetches waiting for the person on this node. Only this
 * node's own API reaches them, never its tunnel.
 *
 * @param {ShareContext} ctx - The node's module context
 * @returns {FileHolds} The holds
 */
export const nodeFileHolds = ctx => nodeShare(ctx).holds;
