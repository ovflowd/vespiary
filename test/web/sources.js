import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";

import { WEB_DIR } from "../../src/api/routes/web.js";

/**
 * @typedef {object} ApiCall
 * @property {string} file     path relative to web/
 * @property {number} line
 * @property {string} method   HTTP method
 * @property {string} path     path under /api/v1, template expressions replaced by `x`, query string removed
 * @property {string} raw      the literal as written
 */

const API_METHODS = /** @type {Record<string, string>} */ ({
  get: "GET",
  post: "POST",
  put: "PUT",
  patch: "PATCH",
  del: "DELETE",
  stream: "GET",
});

/**
 * Every file under web/, recursively, with its text.
 * @returns {Promise<{ file: string, text: string }[]>}
 */
export async function webFiles() {
  const entries = await readdir(WEB_DIR, { recursive: true, withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const full = join(entry.parentPath, entry.name);
    const text = await readFile(full, "utf8");
    files.push({ file: relative(WEB_DIR, full).split("\\").join("/"), text });
  }
  return files.toSorted((a, b) => a.file.localeCompare(b.file));
}

/** @param {string} text @param {number} index */
const lineAt = (text, index) => text.slice(0, index).split("\n").length;

/**
 * Reads a string or template literal starting at `start` (the opening quote); `${…}` expressions become `x`.
 * @param {string} text
 * @param {number} start
 * @returns {{ value: string, raw: string } | null}
 */
function readLiteral(text, start) {
  const quote = text[start];
  if (quote !== '"' && quote !== "'" && quote !== "`") return null;
  let value = "";
  let index = start + 1;
  while (index < text.length) {
    const char = text[index];
    if (char === "\\") {
      value += text[index + 1];
      index += 2;
      continue;
    }
    if (char === quote) return { value, raw: text.slice(start, index + 1) };
    if (quote === "`" && char === "$" && text[index + 1] === "{") {
      let depth = 1;
      index += 2;
      while (index < text.length && depth > 0) {
        if (text[index] === "{") depth++;
        else if (text[index] === "}") depth--;
        index++;
      }
      value += "x";
      continue;
    }
    value += char;
    index++;
  }
  return null;
}

/**
 * Finds every `api.<method>(…)` call in the dashboard's JavaScript. Calls whose first argument is not a string or
 * template literal are returned in `dynamic`, so a test can insist that every path stays statically checkable.
 * @param {{ file: string, text: string }[]} files
 */
export function apiCalls(files) {
  /** @type {ApiCall[]} */
  const calls = [];
  /** @type {{ file: string, line: number, snippet: string }[]} */
  const dynamic = [];
  const pattern = /\bapi\.(get|post|put|patch|del|stream)\(\s*/g;
  for (const { file, text } of files) {
    if (!file.endsWith(".js") || file === "js/lib/api.js") continue;
    for (const found of text.matchAll(pattern)) {
      const start = found.index + found[0].length;
      const literal = readLiteral(text, start);
      const line = lineAt(text, found.index);
      if (!literal) {
        dynamic.push({ file, line, snippet: text.slice(found.index, found.index + 60) });
        continue;
      }
      calls.push({
        file,
        line,
        method: API_METHODS[found[1]],
        path: literal.value.split("?")[0],
        raw: literal.raw,
      });
    }
  }
  return { calls, dynamic };
}

/**
 * Static `import … from "…"` and `import("…")` specifiers of a module's source.
 * @param {string} text
 */
export function importSpecifiers(text) {
  const specifiers = [];
  for (const found of text.matchAll(/(?:^|\n)\s*(?:import|export)\s[^"'`;]*?from\s*["']([^"']+)["']/g)) {
    specifiers.push(found[1]);
  }
  for (const found of text.matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)/g)) specifiers.push(found[1]);
  return specifiers;
}
