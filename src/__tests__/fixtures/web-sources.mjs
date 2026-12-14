import { readdir, readFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';

import { isTestPath, WEB_DIR } from '#api/routes/web-assets.mjs';

/**
 * @import {
 *   ApiCall,
 *   DynamicApiCall,
 *   StringLiteral,
 *   WebFile,
 * } from '#test/types.d.ts'
 */

/** The HTTP method behind each `api.<name>()` helper of the dashboard. */
const API_METHODS = /** @type {Record<string, string>} */ ({
  get: 'GET',
  post: 'POST',
  put: 'PUT',
  patch: 'PATCH',
  del: 'DELETE',
  stream: 'GET',
});

const API_CALL = /\bapi\.(get|post|put|patch|del|stream)\(\s*/g;

/** Characters of context kept for a call whose path is not a literal. */
const SNIPPET_LENGTH = 60;

const QUOTES = new Set(['"', "'", '`']);

/**
 * Reads every file under web/ the dashboard serves (tests excluded),
 * recursively.
 *
 * @returns {Promise<WebFile[]>} The files with their text, sorted by path
 */
export const webFiles = async () => {
  const entries = await readdir(WEB_DIR, {
    recursive: true,
    withFileTypes: true,
  });
  /** @type {WebFile[]} */
  const files = [];

  for (const entry of entries) {
    const file = relative(WEB_DIR, join(entry.parentPath, entry.name));

    if (!entry.isFile() || isTestPath(file)) {
      continue;
    }

    const text = await readFile(join(WEB_DIR, file), 'utf8');
    files.push({ file: file.split(sep).join('/'), text });
  }

  return files.toSorted((a, b) => a.file.localeCompare(b.file));
};

/**
 * Finds the 1-based line of a character offset.
 *
 * @param {string} text - The source
 * @param {number} index - Character offset
 * @returns {number} The line number
 */
const lineAt = (text, index) => text.slice(0, index).split('\n').length;

/**
 * Skips a `${…}` template expression, nested braces included.
 *
 * @param {string} text - The source
 * @param {number} index - Offset just past the `${`
 * @returns {number} Offset just past the closing `}`
 */
const skipExpression = (text, index) => {
  let depth = 1;
  let position = index;

  while (position < text.length && depth > 0) {
    if (text[position] === '{') {
      depth++;
    } else if (text[position] === '}') {
      depth--;
    }

    position++;
  }

  return position;
};

/**
 * Reads a string or template literal starting at its opening quote; `${…}`
 * expressions become `x`.
 *
 * @param {string} text - The source
 * @param {number} start - Offset of the opening quote
 * @returns {StringLiteral | null} The literal, or null when `start` holds no
 * complete literal
 */
const readLiteral = (text, start) => {
  const quote = text[start] ?? '';

  if (!QUOTES.has(quote)) {
    return null;
  }

  let value = '';
  let index = start + 1;

  while (index < text.length) {
    const char = text[index];

    if (char === quote) {
      return { value, raw: text.slice(start, index + 1) };
    }

    if (char === '\\') {
      value += text[index + 1];
      index += 2;
    } else if (quote === '`' && text.startsWith('${', index)) {
      value += 'x';
      index = skipExpression(text, index + 2);
    } else {
      value += char;
      index++;
    }
  }

  return null;
};

/**
 * Finds every `api.<method>(…)` call in the dashboard's JavaScript. Calls whose
 * first argument is not a string or template literal are returned in `dynamic`,
 * so a test can insist that every path stays statically checkable.
 *
 * @param {WebFile[]} files - The dashboard's files, from `webFiles()`
 * @returns {{ calls: ApiCall[], dynamic: DynamicApiCall[] }} The literal calls
 * and the dynamic ones
 */
export const apiCalls = files => {
  /** @type {ApiCall[]} */
  const calls = [];
  /** @type {DynamicApiCall[]} */
  const dynamic = [];

  for (const { file, text } of files) {
    if (!file.endsWith('.mjs') || file === 'js/lib/api.mjs') {
      continue;
    }

    for (const found of text.matchAll(API_CALL)) {
      const literal = readLiteral(text, found.index + found[0].length);
      const line = lineAt(text, found.index);

      if (literal) {
        calls.push({
          file,
          line,
          method: API_METHODS[found[1] ?? ''] ?? '',
          path: literal.value.split('?')[0] ?? '',
          raw: literal.raw,
        });
      } else {
        const snippet = text.slice(found.index, found.index + SNIPPET_LENGTH);
        dynamic.push({ file, line, snippet });
      }
    }
  }

  return { calls, dynamic };
};

/**
 * Lists the specifiers of a module's static `import … from "…"` /
 * `export … from "…"` and `import("…")`.
 *
 * @param {string} text - The module's source
 * @returns {string[]} Static specifiers first, then dynamic ones, each in
 * source order
 */
export const importSpecifiers = text => {
  const statics = text.matchAll(
    /(?:^|\n)\s*(?:import|export)\s[^"'`;]*?from\s*["']([^"']+)["']/g
  );
  const dynamics = text.matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)/g);

  return [...statics, ...dynamics].map(found => found[1] ?? '');
};
