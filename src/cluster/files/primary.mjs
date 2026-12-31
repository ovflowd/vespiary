import { basename, relative, sep } from 'node:path';

import { forbidden, notFound, unavailable } from '#core/errors.mjs';
import { withoutOwner } from '#services/web-chat-uploads.mjs';

import { nodeByRef } from '../node-ref.mjs';
import { getTunnelHub } from '../tunnel/hub.mjs';
import { nodeFileShare } from './node.mjs';
import { FILE_OP_PARAMS } from './protocol.mjs';
import { asleep, enqueueDrop } from './queue.mjs';
import {
  fetchFile,
  putFile,
  queuedFile,
  stageBytes,
  stageSource,
} from './transfer.mjs';

/** @import { Auth } from '#api/types.d.ts' */
/** @import { NodeInfo } from '#services/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/**
 * @import {
 *   AskNode,
 *   FilesPolicy,
 *   NodeShare,
 *   QueuedDrop,
 *   Requester,
 * } from './types.d.ts'
 */

/** Where the primary keeps each node's narrowing of what it shares. */
const FILES_POLICY_NS = 'node-files';

/** @type {FilesPolicy} */
const DEFAULT_FILES_POLICY = Object.freeze({
  readFetch: 'ask',
  outboxFetch: 'auto',
  writes: 'ask',
  disabledRoots: [],
  queueWhileAsleep: true,
});

/** Folders of `files/` that hold nothing a person sent in a chat. */
const OPEN_FOLDERS = new Set(['outgoing', 'nodes']);

/** A file op over a tunnel can take longer than a status call. */
const FILE_CALL_TIMEOUT_MS = 60_000;

/**
 * A node that may share files: it exists and has `files`.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {string} ref - The node id or name
 * @returns {Promise<NodeInfo>} The node
 */
const sharingNode = async (ctx, ref) => {
  const node = await nodeByRef(ctx, ref);

  if (!node.capabilities.includes('files')) {
    throw forbidden(`node ${node.name} does not share files`);
  }

  return node;
};

/**
 * How to ask one node a file op: this node answers itself, a satellite over
 * its tunnel. Members hold no tunnels to each other, so another member's
 * files are reached from that member.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {NodeInfo} node - The node
 * @returns {AskNode} The asker
 */
const askerFor = (ctx, node) => async (op, params) => {
  const nodeId = node.id;

  if (nodeId === ctx.nodeId) {
    const parsed = FILE_OP_PARAMS[op].parse(params);
    const answer = await nodeFileShare(ctx)[op](parsed);

    return answer;
  }

  if (node.role !== 'satellite') {
    throw unavailable(
      `node ${node.name} is a member of the cluster: its files are reached from its own dashboard or CLI`
    );
  }

  const hub = getTunnelHub(ctx);

  if (!hub?.connected(nodeId)) {
    throw unavailable(
      `node ${node.name} is not connected: it may be asleep or offline`
    );
  }

  const answer = await hub.call(nodeId, op, params, {
    timeoutMs: FILE_CALL_TIMEOUT_MS,
  });

  return answer;
};

/**
 * The admin's narrowing for a node.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {string} nodeId - The node
 * @returns {Promise<FilesPolicy>} The policy
 */
const policyOf = async (ctx, nodeId) => {
  const stored = await ctx.services.kv.get(FILES_POLICY_NS, nodeId);

  return { ...DEFAULT_FILES_POLICY, ...stored };
};

/**
 * A node that shares files, with a root the policy leaves open, and how to
 * ask it.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {string} ref - The node id or name
 * @param {string} root - The root about to be used
 * @returns {Promise<{ node: NodeInfo, ask: AskNode }>} The node and its asker
 */
const openRoot = async (ctx, ref, root) => {
  const node = await sharingNode(ctx, ref);
  const policy = await policyOf(ctx, node.id);

  if (policy.disabledRoots.includes(root)) {
    throw forbidden(`root ${root} is disabled on the primary`);
  }

  return { node, ask: askerFor(ctx, node) };
};

/**
 * Every node with `files`, with what it shares right now. A node that
 * cannot be reached is listed with its error instead of its roots.
 *
 * @param {ModuleContext} ctx - The module context
 * @returns {Promise<NodeShare[]>} The nodes
 */
const listShares = async ctx => {
  const nodes = await ctx.services.nodes.list();
  /** @type {NodeShare[]} */
  const out = [];

  for (const node of nodes) {
    if (!node.capabilities.includes('files')) {
      continue;
    }

    const policy = await policyOf(ctx, node.id);
    let manifest = null;
    let error = null;

    try {
      manifest = await askerFor(ctx, node)('files.roots', {});
    } catch (caught) {
      error = /** @type {Error} */ (caught).message;
    }

    const { id, name, platform, lastSeenAt } = node;

    out.push({ id, name, platform, lastSeenAt, manifest, error, policy });
  }

  return out;
};

/**
 * How a fetch from a root goes under the node's policy: automatic, after a
 * human's approval, or not at all. `read` roots ask at least; `inbox` roots
 * are never read.
 *
 * @param {FilesPolicy} policy - The node's policy
 * @param {{ root: string, mode: string }} target - The root and its mode
 * @returns {'auto' | 'ask' | 'deny'} The answer
 */
export const fetchAccess = (policy, target) => {
  if (policy.disabledRoots.includes(target.root)) {
    return 'deny';
  }

  if (target.mode === 'outbox') {
    return policy.outboxFetch;
  }

  return target.mode === 'read' ? policy.readFetch : 'deny';
};

/**
 * The orchestrator sends any file. A person sends their own dashboard uploads
 * and what no chat brought: private chats are nobody else's, and a file of
 * another chat platform does not say whose it is.
 *
 * @param {Pick<ModuleContext, 'paths'>} ctx - The module context
 * @param {Auth} auth - The caller
 * @param {{ path: string, uploader: string | null }} file - The file and who
 * sent it in the dashboard chat
 * @returns {void}
 */
const assertMaySend = (ctx, auth, { path, uploader }) => {
  if (auth.role === 'orchestrator') {
    return;
  }

  const [folder, ...inside] = relative(ctx.paths.files, path).split(sep);
  const allowed =
    uploader === null
      ? inside.length > 0 && OPEN_FOLDERS.has(String(folder))
      : uploader === auth.personId;

  if (!allowed) {
    throw forbidden(
      'Only the orchestrator sends a chat file that is not your own upload'
    );
  }
};

/**
 * Stages a file under `files/` for a drop. A chat file that was deleted, as
 * its person was removed, stays on the disk for up to a minute.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {string} source - The file
 * @param {Auth} auth - Who sends it
 * @returns {Promise<{ size: number, sha256: string, name: string, uploader: string | null }>}
 * The staged copy, and who sent the file in the dashboard chat
 */
const stageFile = async (ctx, source, auth) => {
  const { webChat } = ctx.services;
  const deleted = await webChat.deletedUploads([basename(source)]);

  if (deleted.size > 0) {
    throw notFound(`${source} was deleted`);
  }

  /** @type {string | null} */
  let uploader = null;
  const { path: _, ...staged } = await stageSource(ctx, source, async path => {
    uploader = await webChat.uploaderOf(path);
    assertMaySend(ctx, auth, { path, uploader });
  });

  return { ...staged, name: withoutOwner(staged.name), uploader };
};

/**
 * The file sharing of every node, as the primary drives it: it narrows what
 * each node's own config allows with an admin's policy, talks to the node
 * (itself, or a satellite over its tunnel), moves bytes in chunks checked
 * against a sha256, and keeps what it fetched under
 * `$VESPIARY_HOME/files/nodes/<node>/`. Approvals and audit sit in the
 * callers: the MCP tools ask a human, admins on the API and CLI act at once.
 *
 * @param {ModuleContext} ctx - The module context
 * @returns {{ list: () => Promise<NodeShare[]>; sharingNode: (ref: string) => Promise<NodeInfo>; policyOf: (nodeId: string) => Promise<FilesPolicy>; setPolicy(ref: string, patch: Partial<FilesPolicy>): Promise<FilesPolicy>; roots(ref: string): Promise<object>; look(ref: string, op: 'files.ls' | 'files.stat', params: { root: string; } & Record<string, unknown>): Promise<any>; fetch(ref: string, params: { root: string; path: string; sha256?: string | null; }): ReturnType<typeof fetchFile>; put(ref: string, params: { root: string; name: string; sha256: string; uploader?: string | null; }, by?: Requester): Promise<any>; deliver(entry: QueuedDrop): Promise<any>; stageSource: (source: string, auth: Auth) => ReturnType<typeof stageFile>; stageBytes: (bytes: Buffer) => ReturnType<typeof stageBytes>; }}
 * Operations for listing, granting, revoking, and reading node shares.
 */
export const createNodeFiles = ctx => ({
  /**
   * Every node with `files` and what it shares.
   *
   * @returns {Promise<NodeShare[]>} The nodes
   */
  list: () => listShares(ctx),

  /**
   * A node that may share files.
   *
   * @param {string} ref - The node id or name
   * @returns {Promise<NodeInfo>} The node
   */
  sharingNode: ref => sharingNode(ctx, ref),

  /**
   * A node's policy.
   *
   * @param {string} nodeId - The node
   * @returns {Promise<FilesPolicy>} The policy
   */
  policyOf: nodeId => policyOf(ctx, nodeId),

  /**
   * Narrows a node's policy. Only the narrowing lives here: the node's own
   * config stays the ceiling.
   *
   * @param {string} ref - The node id or name
   * @param {Partial<FilesPolicy>} patch - What to change
   * @returns {Promise<FilesPolicy>} The new policy
   */
  async setPolicy(ref, patch) {
    const node = await nodeByRef(ctx, ref);
    const { kv } = ctx.services;

    return kv.transaction(async () => {
      // The row is made first, so that the first change has one to lock too.
      await kv.compareAndSet(FILES_POLICY_NS, node.id, undefined, {});

      // FOR UPDATE: what the patch leaves out is written back as read here.
      const stored = await kv.get(FILES_POLICY_NS, node.id, { lock: true });
      const next = { ...DEFAULT_FILES_POLICY, ...stored, ...patch };

      await kv.set(FILES_POLICY_NS, node.id, next);

      return next;
    });
  },

  /**
   * What one node shares, and its policy.
   *
   * @param {string} ref - The node id or name
   * @returns {Promise<object>} The manifest and the policy
   */
  async roots(ref) {
    const node = await sharingNode(ctx, ref);
    const manifest = await askerFor(ctx, node)('files.roots', {});
    const policy = await policyOf(ctx, node.id);

    return { node: node.id, name: node.name, manifest, policy };
  },

  /**
   * Asks a node a read-only file op on an open root.
   *
   * @param {string} ref - The node id or name
   * @param {'files.ls' | 'files.stat'} op - The op
   * @param {{ root: string } & Record<string, unknown>} params - Its parameters
   * @returns {Promise<any>} The node's answer
   */
  async look(ref, op, params) {
    const { ask } = await openRoot(ctx, ref, params.root);
    const answer = await ask(op, params);

    return answer;
  },

  /**
   * Copies a file from a node to the primary.
   *
   * @param {string} ref - The node id or name
   * @param {{ root: string, path: string, sha256?: string | null }} params
   * - The file and the sha256 it must have
   * @returns {ReturnType<typeof fetchFile>} Where it was saved
   */
  async fetch(ref, params) {
    const { node, ask } = await openRoot(ctx, ref, params.root);
    const saved = await fetchFile(ctx, { nodeId: node.id, ask }, params);

    return saved;
  },

  /**
   * Drops a staged file into a node's inbox root. A satellite that is asleep
   * gets it once it is back, when its policy keeps drops for it and the
   * caller says who asked.
   *
   * @param {string} ref - The node id or name
   * @param {{ root: string, name: string, sha256: string, uploader?: string | null }}
   * params - The inbox, the name, the staged file's sha256, and who sent the
   * file in the dashboard chat
   * @param {Requester} [by] - Who asked, to queue it for a node
   * that is away
   * @returns {Promise<any>} The name the node gave it, or the queued drop
   */
  async put(ref, params, by) {
    const { node, ask } = await openRoot(ctx, ref, params.root);

    if (by && asleep(ctx, node)) {
      const policy = await policyOf(ctx, node.id);

      if (policy.queueWhileAsleep) {
        const queued = await enqueueDrop(ctx, node, { ...params, by });

        return queued;
      }
    }

    const landed = await putFile(ctx, ask, params);

    return landed;
  },

  /**
   * Sends a queued drop to its node, which is back: the node, its policy and
   * its root are checked again, as for a new drop.
   *
   * @param {QueuedDrop} entry - The drop
   * @returns {Promise<any>} The name the node gave it
   */
  async deliver(entry) {
    const { node, ask } = await openRoot(ctx, entry.node, entry.root);
    const policy = await policyOf(ctx, node.id);

    if (entry.by.via === 'mcp' && policy.writes === 'deny') {
      throw forbidden(`drops into ${node.name} are not allowed`);
    }

    const landed = await putFile(ctx, ask, {
      root: entry.root,
      name: entry.name,
      sha256: entry.sha256,
      staged: queuedFile(ctx, entry.id),
    });

    return landed;
  },

  /**
   * Stages a file under `files/` for a drop.
   *
   * @param {string} source - The file
   * @param {Auth} auth - Who sends it
   * @returns {ReturnType<typeof stageFile>} The staged copy
   */
  stageSource: (source, auth) => stageFile(ctx, source, auth),

  /**
   * Stages uploaded bytes for a drop.
   *
   * @param {Buffer} bytes - The content
   * @returns {ReturnType<typeof stageBytes>} The staged copy
   */
  stageBytes: bytes => stageBytes(ctx, bytes),
});
