import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempDisposable, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';

import { isPlainObject } from '#config/plain-object.mjs';
import { invalid } from '#core/errors.mjs';
import { sameJson } from '#core/same-json.mjs';

/** @import { Client, Io } from './types.d.ts' */

/** @typedef {Record<string, { value: any, version: number }>} SectionEntries */

const EDIT_HEADER =
  '# Vespiary settings. Secret fields show secret:<id> refs; replace one with plaintext to change it.\n';

/**
 * Splits `$VISUAL`/`$EDITOR` into argv without a shell (quoted arguments are
 * not supported, paths with spaces are).
 *
 * @param {NodeJS.ProcessEnv} env - The environment
 * @returns {{ command: string, args: string[] }} The editor and its arguments
 */
const editorCommand = env => {
  const [command = 'vi', ...args] = (env.VISUAL || env.EDITOR || 'vi')
    .trim()
    .split(/\s+/);

  return { command, args };
};

/**
 * Opens `file` in the user's editor and waits until it exits successfully.
 *
 * @param {Io} io - The process streams and environment
 * @param {string} file - The file to edit
 * @returns {Promise<void>}
 */
const runEditor = async (io, file) => {
  const { command, args } = editorCommand(io.env);
  const child = spawn(command, [...args, file], {
    stdio: 'inherit',
    env: io.env,
  });
  let code;

  try {
    [code] = await once(child, 'exit');
  } catch (error) {
    throw invalid(
      `cannot start editor ${command}: ${/** @type {Error} */ (error).message}`,
      undefined,
      error
    );
  }

  if (code !== 0) {
    throw invalid(`editor ${command} exited with ${code}; nothing changed`);
  }
};

/**
 * Lets the user edit a YAML document in a private temporary file.
 *
 * @param {Io} io - The process streams and environment
 * @param {{ name: string, document: unknown }} options - The file's base
 * name and what to edit
 * @returns {Promise<unknown>} The edited document
 */
const editDocument = async (io, { name, document }) => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'vespiary-edit-'));
  const file = join(dir.path, `${name}.yaml`);

  await writeFile(
    file,
    `${EDIT_HEADER}${stringifyYaml(document, { lineWidth: 0 })}`,
    { mode: 0o600 }
  );
  await runEditor(io, file);

  const text = await readFile(file, 'utf8');

  return parseYaml(text);
};

/**
 * Reads the current value and version of each section.
 *
 * @param {Client} client - The daemon
 * @param {readonly string[]} sections - The sections
 * @returns {Promise<SectionEntries>} Section → value and version
 */
const readSections = async (client, sections) => {
  /** @type {SectionEntries} */
  const entries = {};

  for (const section of sections) {
    const entry = await client.get(`/settings/${section}`);

    entries[section] = { value: entry.value, version: entry.version };
  }

  return entries;
};

/**
 * Writes the sections the edit changed, each guarded by the version it was
 * read at.
 *
 * @param {Client} client - The daemon
 * @param {SectionEntries} before - What was read
 * @param {Record<string, unknown>} edited - Section → edited value
 * @returns {Promise<string[]>} The sections written
 */
const applyEdits = async (client, before, edited) => {
  /** @type {string[]} */
  const changed = [];

  for (const [section, previous] of Object.entries(before)) {
    const next = edited[section];

    if (next === undefined || sameJson(next, previous.value)) {
      continue;
    }

    if (!isPlainObject(next)) {
      throw invalid(`${section} must be a mapping`);
    }

    await client.put(`/settings/${section}`, next, {
      headers: { 'if-match': `"${previous.version}"` },
    });
    changed.push(section);
  }

  return changed;
};

/**
 * Edits one section, or all of them, as YAML in `$VISUAL`/`$EDITOR`, then
 * applies what changed with version checks.
 *
 * @param {{ io: Io, client: Client }} context - The process streams and the
 * daemon
 * @param {{ sections: readonly string[], single: string | undefined }} options
 * - The sections to edit, and the one section when only one was asked for
 * @returns {Promise<string[]>} The sections changed
 */
export const editSettings = async ({ io, client }, { sections, single }) => {
  const before = await readSections(client, sections);
  const document = single
    ? before[single]?.value
    : Object.fromEntries(
        Object.entries(before).map(([name, entry]) => [name, entry.value])
      );
  const edited = await editDocument(io, {
    name: single ?? 'settings',
    document,
  });
  const editedSections = single ? { [single]: edited } : edited;

  if (!isPlainObject(editedSections)) {
    throw invalid('the edited file must be a mapping');
  }

  const changed = await applyEdits(client, before, editedSections);

  return changed;
};
