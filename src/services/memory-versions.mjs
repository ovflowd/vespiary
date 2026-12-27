import { invalid, notFound } from '#core/errors.mjs';

import { openText, writerOf } from './memory-content.mjs';
import { sameText } from './memory-embeddings.mjs';

/** @import {ServiceDeps} from './types.d.ts' */
/** @import {Input,Memory} from './memory-content.mjs' */

/** Earlier texts kept per memory. */
const KEPT_VERSIONS = 20;

/** Copy the current text before an edit replaces it. It stays sealed for the
 * same memory, so no plaintext or second key is involved. Text that needs
 * review may hold a credential, and text only one person may review may repeat
 * their private notes, so neither is copied.
 * @param {ServiceDeps & {versioned?: Set<string>}} deps - Store and notes
 * whose text has already changed in this batch
 * @param {string} actor - Who is replacing it
 * @param {Memory} old - Memory about to change
 * @param {{title:string,body:string,tags:string[]}} value - New text
 */
export const keepVersion = async (
  { store, clock, versioned },
  actor,
  old,
  value
) => {
  const { id } = old;
  if (versioned?.has(id) || sameText(old, value)) {
    return;
  }
  versioned?.add(id);
  if (old.needsReview || old.reviewerId) {
    return;
  }
  await store.run(
    'INSERT INTO memory_versions(memory_id,nonce,ciphertext,tag,actor,replaced_at) SELECT id,nonce,ciphertext,tag,?,? FROM memories WHERE id=?',
    [actor, clock.now(), id]
  );
  await store.run(
    'DELETE FROM memory_versions WHERE memory_id=? AND id NOT IN (SELECT id FROM memory_versions WHERE memory_id=? ORDER BY id DESC LIMIT ?)',
    [id, id, KEPT_VERSIONS]
  );
};

/**
 * List earlier texts, newest first.
 * @param {ServiceDeps} deps - Store and key
 * @param {string} id - Memory the caller may edit
 * @returns {Promise<(ReturnType<typeof openText>['value'] & { version: number,
 * actor: string, replacedAt: number })[]>} The earlier texts
 */
export const listVersions = async (deps, id) => {
  const rows = await deps.store.all(
    'SELECT v.*,(SELECT label FROM api_tokens WHERE id=substr(v.actor,7)) AS actor_label FROM memory_versions v WHERE memory_id=? ORDER BY id DESC',
    [id]
  );
  return rows.map(row => ({
    version: Number(row.id),
    ...openText(deps, row, id).value,
    actor: writerOf(row.actor, row.actor_label),
    replacedAt: Number(row.replaced_at),
  }));
};

/**
 * What a restore changes: an earlier text, or an archived memory as it is.
 * @param {ServiceDeps} deps - Store and key
 * @param {Input} q - Command
 * @param {Memory} old - Current memory
 * @returns {Promise<Partial<ReturnType<typeof openText>['value']> & {
 * expiresAt?: null }>} The fields to write
 */
export const restoredFields = async (deps, { version }, old) => {
  if (version === undefined) {
    if (old.status !== 'archived') {
      throw invalid('Expected an archived memory or a version');
    }
    const expired = old.expiresAt !== null && old.expiresAt <= deps.clock.now();
    return expired ? { expiresAt: null } : {};
  }
  const row = await deps.store.get(
    'SELECT * FROM memory_versions WHERE id=? AND memory_id=?',
    [version, old.id]
  );
  if (!row) {
    throw notFound('Version unavailable');
  }
  return openText(deps, row, old.id).value;
};
