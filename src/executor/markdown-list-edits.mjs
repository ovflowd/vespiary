import { setImmediate as turn } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';

import MarkdownIt from '../../web/vendor/markdown-it/markdown-it.esm.min.mjs';
import { MAX_CONFLICT_BYTES } from './constants.mjs';

/** @import { Run } from './conflict-hunks.mjs' */
/** @typedef {{start:number,end:number,main:string,incoming:string,resolution:string}} ListEdit */
/** @typedef {{type:string, level:number, map:[number,number]|null, content:string}} Block */
/** @typedef {{references?:Record<string,{href:string,title:string}>}} Environment */
/** @typedef {{items:Map<number,{end:number,list:number}>,references:Set<number>}} Blocks */

const markdown = new MarkdownIt({ html: true });
// Keep the source ranges of definitions for conflict verification.
markdown.disable('strip_references');

/** @param {string[]} lines - Document lines
 * @returns {number} Last possible front matter line */
function frontMatter(lines) {
  const marker = lines[0].trim();
  if (marker !== '---' && marker !== '+++') {
    return -1;
  }
  const end = lines.findIndex((line, i) => i > 0 && line.trimEnd() === marker);
  return end < 0 ? lines.length : end;
}

/** @param {string} text - Full Markdown document
 * @param {Environment} env - Parser environment collecting effective definitions
 * @returns {Blocks} Bullet items by start line and reference definition lines */
function blocks(text, env) {
  const lines = text.split(/\r?\n/);
  const frontMatterEnd = frontMatter(lines);
  const items = new Map();
  const references = new Set();
  let list;
  for (const token of /** @type {Block[]} */ (markdown.parse(text, env))) {
    if (token.type === 'bullet_list_close' && token.level === 0) {
      list = undefined;
    }
    if (!token.map) {
      continue;
    }
    if (token.type === 'reference_definition') {
      const [start, end] = token.map;
      for (let line = start; line < end; line++) {
        references.add(line);
      }
    }
    if (token.type === 'bullet_list_open' && token.level === 0) {
      list = token.map[0];
    }
    if (
      list !== undefined &&
      token.type === 'list_item_open' &&
      token.level === 1
    ) {
      const [start, last] = token.map;
      if (start <= frontMatterEnd) {
        continue;
      }
      let end = last;
      while (end > start && !lines[end - 1].trim()) {
        end--;
      }
      items.set(start, { end, list });
    }
  }
  return { items, references };
}

/** Check inline content from an original document with both reference maps.
 * The parser handles shortcut labels, escaped brackets and images inside links.
 * @param {string} text - Original side of the merge
 * @param {Environment} merged - Effective definitions in the resolution
 * @returns {boolean} Whether the original references still render the same */
function preservesReferences(text, merged) {
  /** @type {Environment} */
  const original = {};
  const tokens = /** @type {Block[]} */ (markdown.parse(text, original));
  if (isDeepStrictEqual(original.references, merged.references)) {
    return true;
  }
  return tokens.every(token => {
    if (token.type !== 'inline') {
      return true;
    }
    /** @type {unknown[]} */
    const before = [];
    /** @type {unknown[]} */
    const after = [];
    markdown.inline.parse(token.content, markdown, original, before);
    markdown.inline.parse(token.content, markdown, merged, after);
    return isDeepStrictEqual(before, after);
  });
}

/** Verify the final documents after replaying a range of multiple commits.
 * @param {Run} run - Protected Git
 * @param {string} path - Conflicted Markdown path
 * @param {string[]} commits - Original target, reviewed head and replayed head
 * @returns {Promise<boolean>} Whether both original reference maps are preserved */
export async function verifiedListReferences(run, path, commits) {
  const documents = [];
  for (const commit of commits) {
    const entry = await run([
      '--literal-pathspecs',
      'ls-tree',
      '-z',
      commit,
      '--',
      path,
    ]);
    const blob = /^100644 blob ([a-f0-9]{40,64})\t/.exec(entry)?.[1];
    if (!blob) {
      return false;
    }
    const document = await listDocument(run, blob);
    if (document === undefined) {
      return false;
    }
    documents.push(document);
  }
  const env = {};
  await turn();
  markdown.parse(documents.pop(), env);
  const preserved = await allPreserveReferences(documents, env);
  return preserved;
}

/** @param {string[]} originals - Original sides of the merge
 * @param {Environment} merged - Effective definitions in the resolution
 * @returns {Promise<boolean>} Whether all their references still render the same */
async function allPreserveReferences(originals, merged) {
  for (const original of originals) {
    await turn();
    if (!preservesReferences(original, merged)) {
      return false;
    }
  }
  return true;
}

/** Read a bounded UTF-8 blob before using it as Markdown evidence.
 * @param {Run} run - Protected Git
 * @param {string} blob - Blob object or tree path
 * @returns {Promise<string|undefined>} Contents when safe to inspect */
export async function listDocument(run, blob) {
  const size = await run(['cat-file', '-s', blob]);
  if (Number(size) > MAX_CONFLICT_BYTES) {
    return;
  }
  const text = await run(['cat-file', 'blob', blob]);
  if (text.includes('\0') || Buffer.byteLength(text) !== Number(size)) {
    return;
  }
  if (text.includes('\uFFFD')) {
    const original = await run(['rev-parse', blob]);
    const decoded = await run(['hash-object', '--stdin'], text);
    if (original.trim() !== decoded.trim()) {
      return;
    }
  }
  return text;
}

/** Read the two original conflict stages, including clean changes outside hunks.
 * @param {Run} run - Protected Git
 * @param {string} path - Markdown path
 * @param {string[]} entries - The unmerged index entries for one file
 * @returns {Promise<string[]|undefined>} Original documents when both are available */
export async function listDocuments(run, path, entries) {
  if (!/\.md$/i.test(path)) {
    return;
  }
  const documents = [];
  const stages = entries.map(entry =>
    /^[0-7]{6} ([a-f0-9]{40,64}) ([23])\t/.exec(entry)
  );
  for (const stage of [2, 3]) {
    const blob = stages.find(match => match?.[2] === String(stage))?.[1];
    if (!blob) {
      return;
    }
    const text = await listDocument(run, blob);
    if (text === undefined) {
      return;
    }
    documents.push(text);
  }
  return documents;
}

/** Require complete entries and keep every definition edit under review.
 * The parser emits definitions even when an earlier definition shadows them.
 * @param {string} body - Nonempty text of the edit
 * @param {number} start - Starting line in the full document
 * @param {Blocks} parsed - Markdown ranges
 * @returns {boolean} Whether the edit consists of items of a single list */
function wholeItems(body, start, { items, references }) {
  const lines = body.trimEnd().split('\n');
  if (lines.some((_, index) => references.has(start + index))) {
    return false;
  }
  let index = lines.findIndex(value => value.trim());
  const list = items.get(start + index)?.list;
  while (index < lines.length) {
    const item = items.get(start + index);
    if (!item || item.list !== list || item.end > start + lines.length) {
      return false;
    }
    index = item.end - start;
    while (index < lines.length && !lines[index].trim()) {
      index++;
    }
  }
  return true;
}

/** Prove that each side and the combination occupy whole items of one list.
 * Keep merged context for the item boundaries and original context for reference
 * resolution. Git may have merged a definition cleanly outside a list conflict.
 * Parsing a large document takes long in the daemon's one thread, so everything
 * else gets a turn before each parse.
 * @param {string} text - Original file with conflict markers
 * @param {ListEdit[]} edits - All edits in file order
 * @param {string[]|undefined} originals - Original documents from both stages
 * @returns {Promise<Set<number>>} Start offsets of verified list edits */
export async function verifiedListEdits(text, edits, originals) {
  if (!originals || !edits.length) {
    return new Set();
  }
  const verified = new Set(
    edits.filter(edit => edit.resolution.trim()).map(edit => edit.start)
  );
  for (const side of /** @type {const} */ ([
    'main',
    'incoming',
    'resolution',
  ])) {
    let document = '';
    let cursor = 0;
    let line = 0;
    const spans = edits.map(edit => {
      const context = text.slice(cursor, edit.start);
      const body = edit[side];
      document += context + body;
      cursor = edit.end;
      line += context.split('\n').length - 1;
      const start = line;
      line += body.split('\n').length - 1;
      return { edit, start, body };
    });
    document += text.slice(cursor);
    const env = {};
    await turn();
    const parsed = blocks(document, env);
    if (side === 'resolution' && verified.size) {
      const preserved = await allPreserveReferences(originals, env);
      if (!preserved) {
        return new Set();
      }
    }
    for (const { edit, start, body } of spans) {
      if (
        verified.has(edit.start) &&
        body.trim() &&
        !wholeItems(body, start, parsed)
      ) {
        verified.delete(edit.start);
      }
    }
  }
  return verified;
}
