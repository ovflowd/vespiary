import { api, ApiError } from './api.mjs';
import { memoryKey } from './memory-key.mjs';

/** @import {Candidate} from './file-selection.mjs' */
/** @typedef {{name:string,text:string}} NoteFile */
/** @typedef {{title:string,body:string}} Section */
/** @typedef {{sections:Section[],duplicates:number}} Preview */
/** @typedef {Candidate & {note?:NoteFile,preview?:Preview,sections?:Section[],duplicates?:number,ids?:string[],error?:string,paused?:boolean}} Row */

/** Recompute ownership in selection order without losing suppressed sections.
 * @param {Row[]} rows - Current selection
 * @returns {Row[]} Preview rows reconciled with the sections still available to import.
 */
export const reconcile = rows => {
  const saved = new Set(
    rows.flatMap(row =>
      row.ids
        ? (row.preview?.sections.map(section => memoryKey(section.body)) ?? [])
        : []
    )
  );
  const seen = new Set();
  return rows.map(row => {
    if (!row.preview || row.ids || row.error) {
      return row;
    }
    const available = row.preview.sections.filter(
      section => !saved.has(memoryKey(section.body))
    );
    const total = row.preview.sections.length + row.preview.duplicates;
    const sections = available.filter(section => {
      const key = memoryKey(section.body);
      if (seen.has(key)) {
        return false;
      }
      seen.add(key);
      return true;
    });
    return {
      ...row,
      preview: { sections: available, duplicates: total - available.length },
      sections,
      duplicates: total - sections.length,
      skipped: !sections.length,
    };
  });
};

/**
 * @param {Row} row - Previewed note
 * @returns {boolean} Whether the row has selected sections and is ready to import.
 */
export const ready = row =>
  Boolean(row.sections?.length && !row.ids && !row.error);

/** @param {Row} row - Current preview or result
 * @param {boolean} commit - Only import new sections
 * @returns {boolean | undefined} Whether the row can participate in the requested preview or import.
 */
const eligible = (row, commit) =>
  row.note && !row.ids && !row.error && (commit ? ready(row) : !row.preview);

/** @param {Row} row - Candidate
 * @param {Row} only - Retry target
 * @param {boolean} commit - Retry import or preview
 * @returns {boolean | undefined} Whether this row is included in the current retry.
 */
const retrying = (row, only, commit) =>
  row === only || (only.paused && row.paused && !!row.preview === commit);

/** @typedef {{row:Row,i:number}} Entry */
/** @typedef {{scope:string, projectId?:string, commit:boolean, only?:Row}} Operation */

/** Allow room for the JSON envelope within the 1 MiB request limit.
 * @param {Entry[]} queue - Files within the selection's count and byte limits
 * @returns {Entry[][]} Batches of file entries grouped to fit the request budget.
 */
const groupFiles = queue => {
  /** @type {Entry[][]} */
  const batches = [];
  let size = 0;
  let sections = 0;
  const encoder = new TextEncoder();
  for (const entry of queue) {
    const bytes = encoder.encode(JSON.stringify(entry.row.note)).length + 1;
    // Estimate before preview. The server handles fences and hidden controls.
    const text = entry.row.note?.text ?? '';
    const headings = text.match(/^ {0,3}#{1,6}\s+.+$/gm)?.length ?? 0;
    const count = headings + Number(!/^ {0,3}#{1,6}\s/.test(text));
    if (!size || size + bytes > 1040000 || sections + count > 500) {
      batches.push([]);
      size = 0;
      sections = 0;
    }
    batches.at(-1)?.push(entry);
    sections += count;
    size += bytes;
  }
  return batches;
};

/** @param {Entry[]} batch - Files in request order
 * @param {Operation} operation - Destination and action
 * @param {AbortSignal} signal - Dialog lifetime
 * @param {Row[]} next - Results in selection order
 */
const sendBatch = async (batch, { scope, projectId, commit }, signal, next) => {
  const { results } = await api.post(
    '/memories',
    {
      action: commit ? 'import' : 'preview',
      scope,
      projectId,
      perFile: true,
      files: batch.map(({ row }) => row.note),
    },
    { signal }
  );
  for (const [index, { row, i }] of batch.entries()) {
    const result = results[index];
    next[i] = result.error
      ? failed(row, result.error)
      : {
          ...row,
          error: undefined,
          paused: false,
          ...(commit
            ? { ...result, skipped: !result.ids.length }
            : { preview: result }),
        };
  }
};

/** Split only rejected requests. A network failure may have committed.
 * @param {Row[]} rows - Selection
 * @param {Operation} options - Operation
 * @param {AbortSignal} signal - Dialog lifetime
 * @param {(message:string)=>void} progress - Current batch
 * @returns {Promise<Row[]>} The rows updated with the results of the import request.
 */
export const requestFiles = async (rows, options, signal, progress) => {
  const { commit, only } = options;
  const next = [...rows];
  const queue = rows
    .map((row, i) => ({ row, i }))
    .filter(({ row }) =>
      only ? retrying(row, only, commit) : eligible(row, commit)
    );
  const batches = groupFiles(queue);
  let completed = 0;
  while (batches.length && !signal.aborted) {
    const batch = batches.shift();
    if (!batch?.length) {
      continue;
    }
    progress(
      `${commit ? 'Importing' : 'Checking'} ${completed + batch.length} of ${queue.length}`
    );
    try {
      await sendBatch(batch, options, signal, next);
    } catch (error) {
      const status = error instanceof ApiError ? error.status : 0;
      if (batch.length > 1 && [400, 413].includes(status)) {
        const middle = Math.ceil(batch.length / 2);
        batches.unshift(batch.slice(0, middle), batch.slice(middle));
        continue;
      }
      const paused = status === 429;
      if (paused) {
        batch.push(...batches.splice(0).flat());
      }
      for (const { row, i } of batch) {
        next[i] = failed(
          row,
          error instanceof Error ? error.message : 'Request failed',
          paused
        );
      }
    }
    completed += batch.length;
  }
  return next;
};

/** @param {Row} row - Unsuccessful file
 * @param {string} error - Server message
 * @param {boolean} [paused] - Resume remaining batches together
 * @returns {{ error: string; paused: boolean; skipped: boolean; path: string; file?: File; reason?: string; note?: NoteFile; preview?: Preview; sections?: Section[]; duplicates?: number; ids?: string[] }} The row annotated with its error and whether the import is paused.
 */
const failed = (row, error, paused = false) => ({
  ...row,
  error,
  paused,
  skipped: true,
});
