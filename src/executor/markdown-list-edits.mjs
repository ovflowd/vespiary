import MarkdownIt from '../../web/vendor/markdown-it/markdown-it.esm.min.mjs';

/** @typedef {{start:number,end:number,main:string,incoming:string,resolution:string}} ListEdit */
/** @typedef {{type:string, level:number, map:[number,number]|null}} Block */

const markdown = new MarkdownIt({ html: true });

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
 * @returns {Map<number,{end:number,list:number}>} Top-level bullet items by start line */
function items(text) {
  const lines = text.split(/\r?\n/);
  const frontMatterEnd = frontMatter(lines);
  const found = new Map();
  let list;
  for (const token of /** @type {Block[]} */ (markdown.parse(text, {}))) {
    if (token.type === 'bullet_list_open' && token.level === 0 && token.map) {
      list = token.map[0];
    }
    if (token.type === 'bullet_list_close' && token.level === 0) {
      list = undefined;
    }
    if (
      list !== undefined &&
      token.type === 'list_item_open' &&
      token.level === 1 &&
      token.map
    ) {
      const [start, last] = token.map;
      if (start <= frontMatterEnd) {
        continue;
      }
      let end = last;
      while (end > start && !lines[end - 1].trim()) {
        end--;
      }
      found.set(start, { end, list });
    }
  }
  return found;
}

/** Prove that each side and the combination occupy whole items of one list.
 * Parse the full file in all three forms so fences, HTML blocks and item
 * continuations outside the hunk count toward the decision.
 * @param {string} text - Original file with conflict markers
 * @param {ListEdit[]} edits - All edits in file order
 * @returns {Set<number>} Start offsets of verified list edits */
export function verifiedListEdits(text, edits) {
  const verified = new Set(edits.map(edit => edit.start));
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
    const listItems = items(document);
    for (const { edit, start, body } of spans) {
      if (!verified.has(edit.start) || !body.trim()) {
        continue;
      }
      const lines = body.trimEnd().split('\n');
      let index = lines.findIndex(value => value.trim());
      const list = listItems.get(start + index)?.list;
      while (index < lines.length) {
        const item = listItems.get(start + index);
        if (!item || item.list !== list || item.end > start + lines.length) {
          verified.delete(edit.start);
          break;
        }
        index = item.end - start;
        while (index < lines.length && !lines[index].trim()) {
          index++;
        }
      }
    }
  }
  return verified;
}
