import { hash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

import { z } from 'zod';

import { includesCommit } from './reviewed-range.mjs';

/** @import { GitOptions } from '#executor/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { KvService } from '#services/types.d.ts' */
/** @import { PushProject } from '../types.d.ts' */
/** @typedef {{id:string,ref:string,old:string,tip:string}} Move */

const namespace = 'merge.publications';

/** @param {string} project - Project ID
 * @param {string} source - Exact granted repository
 * @returns {string} Store key without the remote URL */
const keyFor = (project, source) =>
  hash('sha256', JSON.stringify([project, source]));

/** Only the leader's confirmed swap, after assertParts proved ancestry for
 * every member. A batch advances the ref once. Never infer a push from a
 * reconciliation, an equivalent patch or a candidate seen on the remote.
 * @param {ModuleContext} ctx - Leader
 * @param {string} project - Project ID
 * @param {{source:string,base:string,expected:string,head:string,confirmed:boolean}} target - Verified swap
 * @param {GitOptions} options - Leader's private repository with both commits */
export async function recordPublication(ctx, project, target, options) {
  if (!target.confirmed) {
    return;
  }
  const { kv } = ctx.services;
  try {
    const { source, base, expected: old, head: tip } = target;
    const descends = await includesCommit(options, tip, old);
    if (!descends || old === tip) {
      return;
    }
    const key = keyFor(project, source);
    const move = { id: randomUUID(), ref: `refs/heads/${base}`, old, tip };
    for (;;) {
      const prior = await kv.get(namespace, key);
      const next = [...(prior ?? []), move].slice(-32);
      const saved = await kv.compareAndSet(namespace, key, prior, next);
      if (saved) {
        return;
      }
    }
  } catch (error) {
    ctx.log.warn({ err: error }, 'Could not record protected ref update');
  }
}

const oid = z.string().regex(/^[a-f0-9]{40}$/);
const history = z
  .array(
    z.strictObject({
      id: z.uuid(),
      ref: z.string().startsWith('refs/heads/'),
      old: oid,
      tip: oid,
    })
  )
  .max(32);

/** @param {KvService} kv - Primary store
 * @param {string} project - Leased project
 * @param {string} source - Current repository
 * @returns {Promise<{key:string, moves:Move[]}>} Only this repository's recent pushes */
export async function publications(kv, project, source) {
  const key = keyFor(project, source);
  const saved = await kv.get(namespace, key);
  return { key, moves: history.parse(saved ?? []) };
}

/** Snapshot before ls-remote so a previous landing cannot explain a replay.
 * @param {KvService} kv - Shared store
 * @param {string} project - Project ID
 * @param {PushProject|null|undefined} repo - Granted repository
 * @param {()=>Promise<unknown>} [remote] - Leased satellite read from the primary
 * @returns {undefined|(()=>Promise<(moves:Omit<Move,'id'>[])=>Promise<boolean>>)} Open a verification window */
export function watchLandings(kv, project, repo, remote) {
  if (repo?.sourceKind !== 'git') {
    return;
  }
  const answer = z.strictObject({
    key: z.literal(keyFor(project, repo.source)),
    moves: history,
  });
  /** @returns {Promise<Move[]>} Evidence bound to the granted source */
  const read = async () => {
    const response = await (remote
      ? remote()
      : publications(kv, project, repo.source));
    return answer.parse(response).moves;
  };
  return async () => {
    const prior = await read();
    const marker = prior.at(-1)?.id;
    // A second landing can race the verification read too. Each proven
    // transition consumes its records so a later read cannot reuse them.
    const consumed = new Set();
    return async moves => {
      // The remote can advertise the push before the leader's read-back.
      for (const wait of [0, 100, 400, 1000]) {
        if (wait) {
          await delay(wait);
        }
        const log = await read();
        const index = log.findIndex(item => item.id === marker);
        if (marker && index < 0) {
          return false;
        }
        const recent = log
          .slice(index + 1)
          .filter(move => !consumed.has(move.id));
        const matched = new Set();
        if (moves.every(move => covers(recent, move, matched))) {
          for (const id of matched) {
            consumed.add(id);
          }
          return true;
        }
      }
      return false;
    };
  };
}

/** @param {Move[]} recent - Confirmed pushes since preflight
 * @param {Omit<Move,'id'>} move - Observed transition
 * @param {Set<string>} matched - Records used by this read
 * @returns {boolean} Whether the exact ref advanced without a gap */
function covers(recent, { ref, old, tip }, matched) {
  let current = old;
  for (const move of recent) {
    if (move.ref !== ref) {
      continue;
    }
    if (move.old !== current) {
      return false;
    }
    matched.add(move.id);
    current = move.tip;
    if (current === tip) {
      return true;
    }
  }
  return false;
}
