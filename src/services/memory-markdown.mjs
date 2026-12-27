import { setImmediate } from 'node:timers/promises';

import { isVespiaryError, invalid } from '#core/errors.mjs';
import { memoryKey } from '#web/lib/memory-key.mjs';

import { fields } from './memory-content.mjs';
import { cleanRecord, cleanBody } from './memory-validation.mjs';
/** @import {Input,Memory} from './memory-content.mjs' */
/** @import { z } from 'zod' */

/** Keep heading-like lines inside fenced code with the enclosing note.
 * @param {{name:string,text:string}} file - Uploaded Markdown
 * @returns {Promise<z.infer<typeof fields>[]>} One note per heading section.
 */
const split = async ({ name, text: source }) => {
  const text = cleanBody(source);
  const notes = [];
  let title = name.replace(/\.md$/i, '');
  let lines = [];
  let fence = '';
  for (const raw of [...text.split('\n'), '# End']) {
    const line = raw.replace(/\r$/, '');
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (marker) {
      if (!fence) {
        fence = marker[1];
      } else if (marker[1].startsWith(fence) && !marker[2].trim()) {
        fence = '';
      }
    }
    const heading = !fence && /^ {0,3}#{1,6}\s+(.+)$/.exec(line);
    if (!heading) {
      lines.push(raw);
      continue;
    }
    const body = lines.join('\n').replaceAll(/^\r?\n|\r$/g, '');
    if (body.trim()) {
      const parsed = fields.safeParse(cleanRecord({ title, body }));
      if (!parsed.success) {
        throw invalid('Markdown section exceeds memory limits');
      }
      notes.push(parsed.data);
      if (notes.length % 16 === 0) {
        await setImmediate();
      }
    }
    title = heading[1].trim();
    lines = [];
  }
  if (fence) {
    throw invalid('Unclosed Markdown code fence');
  }
  return notes;
};

/** Keep previews independent so removing a file can reveal a hidden copy.
 * During import the shared set also includes earlier files in this transaction.
 * @param {{name:string,text:string}} file - Uploaded Markdown
 * @param {Set<string>} existing - Destination keys
 * @param {boolean} independent - Preview one file in isolation
 * @returns {Promise<{ sections: z.infer<typeof fields>[], duplicates: number }>} The new
 * notes and how many were skipped.
 */
const planFile = async (file, existing, independent) => {
  const notes = await split(file);
  if (notes.length > 500) {
    throw invalid('Expected 1 to 500 Markdown sections');
  }
  const seen = independent ? new Set() : existing;
  const sections = notes.filter(note => {
    const normalized = memoryKey(note.body);
    if (existing.has(normalized) || seen.has(normalized)) {
      return false;
    }
    seen.add(normalized);
    return true;
  });
  return { sections, duplicates: notes.length - sections.length };
};

/** Bound the upload before splitting files.
 * @param {Input} q - File command
 * @returns {NonNullable<Input['files']>} Bounded files
 */
const filesOf = q => {
  if (!q.files || q.items) {
    throw invalid('Expected Markdown files');
  }
  if (
    q.files.reduce((sum, file) => sum + Buffer.byteLength(file.text), 0) >
    800000
  ) {
    throw invalid('Markdown upload exceeds 800 KB');
  }
  return q.files;
};

/** Deduplicate only against the authorized destination, including pending rows.
 * @param {Input} q - File command
 * @param {Set<string>} existing - Current scope
 * @returns {Promise<(Awaited<ReturnType<typeof planFile>> | { sections: never[], duplicates:
 * number, error: string })[]>} A plan per file, with the error of those that
 * cannot be read.
 */
export const preview = async (q, existing) => {
  const plans = [];
  for (const file of filesOf(q)) {
    await setImmediate();
    try {
      const plan = await planFile(
        file,
        existing,
        !!q.perFile && q.action === 'preview'
      );
      if (q.perFile && !plan.sections.length && !plan.duplicates) {
        throw invalid('Expected 1 to 500 Markdown sections');
      }
      plans.push(plan);
    } catch (error) {
      if (!q.perFile || !isVespiaryError(error) || error.code !== 'E_INVALID') {
        throw error;
      }
      plans.push({ sections: [], duplicates: 0, error: error.message });
    }
  }
  const count = plans.reduce(
    (sum, plan) => sum + plan.sections.length + plan.duplicates,
    0
  );
  if ((!q.perFile && !count) || count > 500) {
    throw invalid('Expected 1 to 500 Markdown sections');
  }
  return plans;
};

/** Preserve the aggregate response unless the caller requested file attribution.
 * @param {Awaited<ReturnType<typeof preview>>} plans - Ordered file plans
 * @param {boolean|undefined} perFile - Return individual outcomes
 * @param {string[]} [ids] - Created IDs in section order, absent for previews
 * @returns {{sections:Awaited<ReturnType<typeof split>>,duplicates:number}|{ids:string[],duplicates:number}|{results:({duplicates:number,error?:string,sections?:Awaited<ReturnType<typeof split>>,ids?:string[]})[]}} Command result
 */
export const fileResult = (plans, perFile, ids) => {
  if (!perFile) {
    const duplicates = plans.reduce((sum, plan) => sum + plan.duplicates, 0);
    return ids
      ? { ids, duplicates }
      : { sections: plans.flatMap(plan => plan.sections), duplicates };
  }
  if (!ids) {
    return { results: plans };
  }
  let offset = 0;
  const results = plans.map(({ sections, ...plan }) => {
    const start = offset;
    offset += sections.length;
    return { ...plan, ids: ids.slice(start, offset) };
  });
  return { results };
};

/** Export readable heading sections without internal ownership metadata.
 * @param {Memory[]} items - Visible notes
 * @returns {string} One Markdown document with a heading per note.
 */
export const markdown = items =>
  items
    .map(item => `# ${item.title.replaceAll('\n', ' ')}\n\n${item.body}`)
    .join('\n\n');
