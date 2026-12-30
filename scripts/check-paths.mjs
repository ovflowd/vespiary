/** What the text of a module says about files that no import shows. */
import { basename, posix } from 'node:path';

/** Comments and web addresses name files without reading them. */
export const MENTIONS =
  /^[ \t]*(\/\/|\/\*\*|\*).*$|\/\*\*(?:(?!\/\*\*).)*?\*\/|https?:\/\/[^\s'"`]+/gm;

/** Imports nothing. */
export const DATA = /\.(?:json|css|html|md|svg|txt)$/;
export const TEST = /\.(?:test|stories)\.mjs$/;

/**
 * @param {string} specifier - Bare import
 * @returns {string} Name of the package, without the path inside it
 */
export const packageOf = specifier =>
  specifier
    .split('/')
    .slice(0, specifier.startsWith('@') ? 2 : 1)
    .join('/');

/**
 * @param {string} text - Text to match as it is
 * @returns {string} Text escaped for use inside a regular expression.
 */
export const literal = text => text.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** @param {string} specifier - Package import
 * @param {Record<string,unknown>} entries - Manifest imports
 * @returns {unknown} Static mapping, if it can be resolved */
export function importTarget(specifier, entries) {
  if (Object.hasOwn(entries, specifier)) {
    return entries[specifier];
  }
  const keys = Object.keys(entries).filter(k => k.includes('*'));
  if (keys.some(k => !/^[^*]+\*$/.test(k))) {
    return;
  }
  const match = keys
    .filter(
      k => specifier.startsWith(k.slice(0, -1)) && specifier.length >= k.length
    )
    .toSorted((a, b) => b.length - a.length)[0];
  const pattern = match && entries[match];
  if (match && typeof pattern === 'string') {
    return pattern.replaceAll('*', () => specifier.slice(match.length - 1));
  }
}

/** Whether an import leaves the project. Its own packages do not, although
 * they are imported by name.
 * @param {string} specifier - Import
 * @param {Set<string>} packages - The project's own
 * @returns {boolean} True for built-in and installed packages */
export const installed = (specifier, packages) =>
  !/^(?:[./#]|file:|data:)/.test(specifier) &&
  !packages.has(packageOf(specifier));

/** Paths a module passes to a worker, a child process, `require` or a mock. */
const LOADS =
  /(?:\b(require)(?:\.resolve)?|\b(import\.meta\.resolve|mock\.module)|\bnew URL)\(\s*(['"`])([\w.#@].*?)\3/g;

/**
 * @param {string} text - Module without comments
 * @param {Set<string>} packages - The project's own
 * @returns {string[]} Specifiers of code that no import statement shows
 */
export const loads = (text, packages) =>
  [...text.matchAll(LOADS)]
    .filter(([, required, asked, , name]) => {
      if (/^[\w@]/.test(name)) {
        return Boolean(required ?? asked) && packages.has(packageOf(name));
      }
      return required || name.startsWith('#')
        ? !DATA.test(name)
        : /\.[cm]?js$/.test(name.split('?')[0]);
    })
    .map(([, , , , name]) => name);

/** Test helpers that read the files their callers ask for. */
const READERS = new Set([
  'src/__tests__/fixtures/repo.mjs',
  'src/__tests__/fixtures/web-sources.mjs',
]);

/** The plain address of a file, which `loads` or the name shows. A folder is
 * there to be searched. */
const BESIDE =
  /new URL\(\s*(['"`])[^'"`$]*\.\w+\1\s*,\s*import\.meta\.url\s*,?\s*\)/g;
const OWN_PATHS =
  /\bimport\.meta\.(?:dirname|filename|url)|\bprocess\.cwd\(\)|\bglob(?:Sync)?\(|\bcreateRequire\b/;

/** Whether a test works out paths by itself, so that any file can matter.
 * @param {string} file - Module
 * @param {string} text - Its text without comments
 * @returns {boolean} True for such tests and for the helpers they do it with */
const findsFiles = (file, text) =>
  READERS.has(file) ||
  (TEST.test(file) && OWN_PATHS.test(text.replaceAll(BESIDE, '')));

/** Modules a test names in a string, to start, read or replace them.
 * @param {string} file - Module; only tests and their helpers count
 * @param {string} text - Its text without comments
 * @param {Map<string,string[]>} byName - Modules by file name
 * @returns {Iterable<string>} The one beside it or below the root, else each match of
 * a longer path and the only match of a bare name */
function named(file, text, byName) {
  if (!TEST.test(file) && !file.includes('__tests__/')) {
    return [];
  }
  // A job writes these files: it must not decide how long the list gets.
  const found = new Set();
  const names = new Set();
  for (const [, , name] of text.matchAll(
    /(['"`])((?:[^'"`\s]*\/)?[\w.-]+\.mjs)\1/g
  )) {
    names.add(name);
  }
  for (const name of names) {
    const path = name.replace(/^(?:\.{0,2}\/)+/, '');
    const all = byName.get(basename(path)) ?? [];
    const exact = [posix.join(posix.dirname(file), name), path].find(p =>
      all.includes(p)
    );
    const same = all.filter(p => p.endsWith(`/${path}`));
    if (exact) {
      found.add(exact);
    } else if (same.length === 1 || path.includes('/')) {
      for (const match of same) {
        found.add(match);
      }
    }
  }
  found.delete(file);
  return found;
}

/** A job writes the tree, and running out of memory can end the daemon. */
const MAX_NAMES = 1_000_000;

/** Keep a test for the files it finds or names itself. The working tree is
 * only for a quick run before the full one, so it goes without.
 * @param {string} file - Module
 * @param {string} text - Its text without comments
 * @param {{names:number,modules:Set<string>,changed:Set<string>,link:(path:string,file:string)=>void,byName:Map<string,string[]>}} graph - Graph so far */
export function addReader(file, text, graph) {
  const { modules, changed, link, byName } = graph;
  if (findsFiles(file, text)) {
    changed.add(file);
  }
  for (const path of named(file, text, byName)) {
    graph.names++;
    if (graph.names > MAX_NAMES) {
      throw new Error('Too many names');
    }
    modules.add(path);
    link(path, file);
  }
}
