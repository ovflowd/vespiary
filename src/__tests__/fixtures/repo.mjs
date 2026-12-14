import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';

import { parse } from 'yaml';

/** The repository root. */
export const ROOT = join(import.meta.dirname, '..', '..', '..');

/**
 * Reads a repository file as UTF-8.
 *
 * @param {string} path - Path relative to the repository root
 * @returns {Promise<string>} The file's text
 */
export const readText = path => readFile(join(ROOT, path), 'utf8');

/**
 * Collects a systemd unit's directives; comments and section headers are left
 * out.
 *
 * @param {string} text - The unit file's text
 * @returns {Map<string, string[]>} Directive name to its values, in file order
 */
export const directives = text => {
  /** @type {Map<string, string[]>} */
  const map = new Map();

  for (const line of text.split('\n')) {
    const match = /^\s*([A-Za-z]+)=(.*)$/.exec(line);

    if (!match) {
      continue;
    }

    const [, key = '', value = ''] = match;
    map.set(key, [...(map.get(key) ?? []), value]);
  }

  return map;
};

/**
 * Parses a repository YAML file with merge keys (`<<: *anchor`) resolved, as
 * Compose does.
 *
 * @param {string} path - Path relative to the repository root
 * @returns {Promise<any>} The parsed document
 */
export const readYaml = async path => {
  const text = await readText(path);
  return parse(text, { merge: true });
};

/**
 * Lists the files under a repository directory whose name passes `filter`.
 *
 * @param {string} dir - Directory relative to the repository root
 * @param {(name: string) => boolean} filter - Accepts a file name
 * @returns {Promise<string[]>} Root-relative paths, sorted
 */
export const listFiles = async (dir, filter) => {
  const entries = await readdir(join(ROOT, dir), {
    recursive: true,
    withFileTypes: true,
  });

  return entries
    .filter(entry => entry.isFile() && filter(entry.name))
    .map(entry => relative(ROOT, join(entry.parentPath, entry.name)))
    .toSorted();
};
