import { invalid } from '#core/errors.mjs';

import { fields } from './memory-content.mjs';
import { cleanRecord, cleanBody } from './memory-validation.mjs';
/** @import {Input,Memory} from './memory-content.mjs' */

/** Keep heading-like lines inside fenced code with the enclosing note.
 * @param {{name:string,text:string}} file - Uploaded Markdown
 */
const split = ({ name, text: source }) => {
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
    }
    title = heading[1].trim();
    lines = [];
  }
  if (fence) {
    throw invalid('Unclosed Markdown code fence');
  }
  return notes;
};

/** Ignore whitespace and casing differences between copies.
 * @param {string} body - Reference text
 */
const key = body => body.trim().replaceAll(/\s+/g, ' ').toLowerCase();

/** Deduplicate only against the authorized destination, including pending rows.
 * @param {Input} q - File command
 * @param {Memory[]} existing - Current scope
 */
export const preview = (q, existing) => {
  if (!q.files || q.items) {
    throw invalid('Expected Markdown files');
  }
  if (
    q.files.reduce((sum, file) => sum + Buffer.byteLength(file.text), 0) >
    800000
  ) {
    throw invalid('Markdown upload exceeds 800 KB');
  }
  const seen = new Set(existing.map(item => key(item.body)));
  const notes = q.files.flatMap(split);
  if (!notes.length || notes.length > 500) {
    throw invalid('Expected 1 to 500 Markdown sections');
  }
  const sections = notes.filter(note => {
    const normalized = key(note.body);
    if (seen.has(normalized)) {
      return false;
    }
    seen.add(normalized);
    return true;
  });
  return { sections, duplicates: notes.length - sections.length };
};

/** Export readable heading sections without internal ownership metadata.
 * @param {Memory[]} items - Visible notes
 */
export const markdown = items =>
  items
    .map(item => `# ${item.title.replaceAll('\n', ' ')}\n\n${item.body}`)
    .join('\n\n');
