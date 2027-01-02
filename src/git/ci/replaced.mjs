import { hash } from 'node:crypto';

import { z } from 'zod';

import { branchJob } from '../branches/work-target.mjs';
import { parseRemote } from '../remote.mjs';

/** @import { KvService } from '#services/types.d.ts' */

export const pending = 'ci.replaced';
export const replacement = z.object({
  project: z.string().min(1),
  repository: z.string(),
  branch: z.string().refine(name => Boolean(branchJob(name))),
  sha: z.string().regex(/^[a-f0-9]{40}$/),
});

/** @param {string} source - Granted remote
 * @returns {string} Repository binding without storing the URL */
export const repositoryKey = source => hash('sha256', source);

/** Leave the API work to the leader. A failed cleanup cannot undo a push.
 * @param {KvService} kv - Shared store
 * @param {{id:string,source:string}} repo - Granted project
 * @param {string} branch - Published ref
 * @param {string} sha - Displaced commit */
export async function replaced(kv, { id: project, source }, branch, sha) {
  try {
    if (!branchJob(branch) || !parseRemote(source)) {
      return;
    }
    const row = replacement.parse({
      project,
      repository: repositoryKey(source),
      branch,
      sha,
    });
    await kv.set(pending, repositoryKey(JSON.stringify(row)), row);
  } catch {
    // Best effort only. Never retry a publication because CI was unavailable.
  }
}

/** Choose between fresh pushes and retries whose cooldown has ended.
 * @param {KvService} kv - Shared store
 * @param {number} now - Host clock
 * @param {boolean} preferRetry - Which class to select when both are available
 * @returns {Promise<{key:string,raw:any}|undefined>} Next available receipt */
export async function nextReceipt(kv, now, preferRetry) {
  const keys = await kv.keys(pending);
  let fallback;
  for (const key of keys) {
    const raw = await kv.get(pending, key);
    if (!raw) {
      continue;
    }
    const retry = Boolean(raw.retryAt);
    if (!retry || raw.retryAt <= now) {
      if (retry === preferRetry) {
        return { key, raw };
      }
      fallback ??= { key, raw };
    }
  }
  return fallback;
}
