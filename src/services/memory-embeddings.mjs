import { z } from 'zod';

import { hasErrorCode } from '#core/errors.mjs';
import { memoryModel } from '#providers/local/memory.mjs';

import { cleanBody } from './memory-validation.mjs';
/** @import {ServiceDeps,SettingsService} from './types.d.ts' */
/** @import {Memory} from './memory-content.mjs' */

const vector = z.array(z.number()).min(1).max(16384);
export const embedding = z.object({ model: z.string(), vector });
/** Keep vectors and optimistic write guards off all API results.
 * @type {WeakMap<object,{nonce:Buffer,embedding?:z.infer<typeof embedding>}>}
 */
export const cache = new WeakMap();

/** Tell a content edit from a metadata-only change.
 * @param {Memory} old - Previous memory
 * @param {{title:string,body:string,tags:string[]}} value - New text
 * @returns {boolean} True when title, body and tags are all unchanged.
 */
export const sameText = (old, value) =>
  old.title === value.title &&
  old.body === value.body &&
  JSON.stringify(old.tags) === JSON.stringify(value.tags);

/**
 * Keep a vector on metadata-only changes, never across a content edit.
 * @param {Memory|undefined} old - Previous memory
 * @param {{title:string,body:string,tags:string[]}} value - New text
 * @returns {{ model: string, vector: number[] } | undefined} The cached vector
 * if it still describes the text.
 */
export const unchangedEmbedding = (old, value) =>
  old && sameText(old, value) ? cache.get(old)?.embedding : undefined;

/** Compare directions independent of the model's normalization.
 * @param {number[]} a - Query
 * @param {number[]} b - Document
 * @returns {number | undefined} Cosine similarity, or undefined when the
 * vectors cannot be compared.
 */
const cosine = (a, b) => {
  const scale = Math.hypot(...a) * Math.hypot(...b);
  if (!scale || a.length !== b.length) {
    return undefined;
  }
  const score = a.reduce((sum, n, i) => sum + n * b[i], 0) / scale;
  return Number.isFinite(score) ? score : undefined;
};

/** A server that answers but is not used needs somebody to look at it.
 * @param {ServiceDeps} deps - Services
 * @param {unknown} error - Why nothing was embedded
 */
const reportRefusal = ({ log }, error) => {
  if (hasErrorCode(error, 'E_CONFLICT')) {
    log.warn(
      { reason: /** @type {Error} */ (error).message },
      'memories are ranked by words only'
    );
  }
};

/** Fill missing vectors in bounded batches outside the write transaction.
 * @param {ServiceDeps & {settings:SettingsService}} deps - Services
 * @param {Memory[]} items - Already authorized notes
 * @param {string} [query] - Omit when indexing an edit
 * @returns {Promise<Map<string, number>>} Similarity to the query by note id,
 * empty without a usable model.
 */
export const similarities = async (deps, items, query) => {
  /** @type {Map<string,number>} */
  const scores = new Map();
  if (!items.length) {
    return scores;
  }
  try {
    const { memoryEmbeddingModel: model } = await deps.settings.get('swarm');
    if (!model) {
      return scores;
    }
    const missing = items
      .filter(item => cache.get(item)?.embedding?.model !== model)
      .slice(0, 32);
    const nomic = model.startsWith('nomic-embed-text');
    const input = missing.map(
      m =>
        (nomic ? 'search_document: ' : '') +
        cleanBody([m.title, m.body, ...m.tags].join('\n'))
    );
    if (query !== undefined) {
      input.push(
        (nomic ? 'search_query: ' : '') + cleanBody(query).slice(0, 8000)
      );
    }
    if (!input.length) {
      return scores;
    }
    const call = await memoryModel(deps.settings, model);
    if (!call) {
      return scores;
    }
    const response = await call('embed', { input });
    const { embeddings } = z
      .object({ embeddings: z.array(vector).length(input.length) })
      .parse(response);
    for (const [index, item] of missing.entries()) {
      const data = cache.get(item);
      if (!data) {
        continue;
      }
      data.embedding = { model, vector: embeddings[index] };
      const { id, title, body, tags } = item;
      const sealed = deps.secrets.seal(
        JSON.stringify({ title, body, tags, embedding: data.embedding }),
        `memory:${id}`
      );
      await deps.store.run(
        'UPDATE memories SET nonce=?,ciphertext=?,tag=? WHERE id=? AND nonce=?',
        [sealed.nonce, sealed.ciphertext, sealed.tag, id, data.nonce]
      );
    }
    if (query !== undefined) {
      compare(items, model, embeddings[input.length - 1], scores);
    }
  } catch (error) {
    // An offline or incompatible runtime must never block lexical retrieval.
    scores.clear();
    reportRefusal(deps, error);
  }
  return scores;
};

/** Compare only vectors created with this model.
 * @param {Memory[]} items - Visible notes
 * @param {string} model - Ollama model
 * @param {number[]} query - Query vector
 * @param {Map<string,number>} scores - Scores by id
 */
const compare = (items, model, query, scores) => {
  for (const item of items) {
    const stored = cache.get(item)?.embedding;
    if (stored?.model === model) {
      const score = cosine(query, stored.vector);
      if (score !== undefined) {
        scores.set(item.id, score);
      }
    }
  }
};
