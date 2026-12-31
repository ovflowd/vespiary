import {
  lstatSync,
  readFileSync,
  readdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

import { z } from 'zod';

import { changes, comparisonBase, git } from './affected.mjs';

const log = 'CHANGELOG.md';
const folder = '.changeset';
const manifest = z.object({
  version: z.string().regex(/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/),
});
const unreleased = '## Unreleased\n';

/** Read regular UTF-8 files only, before writing or consuming anything.
 * @param {string} path - Local file
 * @returns {string} Text with normalized newlines */
function read(path) {
  if (!lstatSync(path).isFile()) {
    throw new Error(`Expected a regular file at ${path}`);
  }
  return new TextDecoder('utf-8', { fatal: true })
    .decode(readFileSync(path))
    .replaceAll('\r\n', '\n');
}

/** @param {string} root - Checkout
 * @returns {Map<string,string>} Pending bullets in filename order */
function pending(root) {
  const dir = join(root, folder);
  const notes = new Map();
  const info = lstatSync(dir, { throwIfNoEntry: false });
  if (!info?.isDirectory()) {
    if (info) {
      throw new Error('Expected a .changeset directory');
    }
    return notes;
  }
  for (const name of readdirSync(dir).toSorted()) {
    if (!name.endsWith('.md') || name === 'README.md') {
      continue;
    }
    const path = `${folder}/${name}`;
    const source = read(join(root, path));
    const match = /^---\n"vespiary": (patch|minor|major)\n---\n([\s\S]+)$/.exec(
      source
    );
    const body = match?.[2].trim();
    if (!body || /^#{1,2}\s/m.test(body)) {
      throw new Error(
        `Invalid changeset ${path}. See CONTRIBUTING.md for the header and release note.`
      );
    }
    notes.set(path, `- ${body.replaceAll(/\n(?=.)/g, '\n  ')}`);
  }
  return notes;
}

/** @param {string} root - Checkout after npm version
 * @param {string} [date] - UTC release date
 */
export function prepare(root, date = new Date().toISOString().slice(0, 10)) {
  const { version } = manifest.parse(
    JSON.parse(read(join(root, 'package.json')))
  );
  const file = join(root, log);
  const text = read(file);
  const notes = pending(root);
  const sections = text.split(/^## /m);
  const [intro, current, ...history] = sections;
  if (
    !current?.startsWith('Unreleased\n') ||
    history.some(
      section =>
        section.split(/\s/)[0] === version || section.startsWith('Unreleased\n')
    )
  ) {
    throw new Error(
      'Expected one leading Unreleased section and a new package version'
    );
  }
  // Existing Unreleased notes predate changesets. Keep them once, including
  // entries without a corresponding file.
  const legacy = current.slice('Unreleased\n'.length).trim();
  const existing = new Set(
    legacy.split(/\n(?=- )/).map(entry => entry.trimEnd())
  );
  const additions = [...notes.values()].filter(note => !existing.has(note));
  const body = [legacy, ...additions].filter(Boolean).join('\n');
  const promotion =
    !version.includes('-') &&
    history.some(section => section.startsWith(`${version}-`));
  if (!body && !promotion) {
    throw new Error('No changes to release');
  }
  const heading = `## ${version} (${z.iso.date().parse(date)})`;
  const previous = history.map(section => `## ${section}`).join('');
  const notesText = body ? `\n${body}\n` : '';
  writeFileSync(
    file,
    `${intro}${unreleased}\n${heading}\n${notesText}${previous ? `\n${previous}` : ''}`
  );
  for (const path of notes.keys()) {
    unlinkSync(join(root, path));
  }
}

/** @param {string} text - Updated changelog
 * @param {string} version - New package version
 * @returns {boolean} Whether the release workflow will find nonempty notes */
function released(text, version) {
  const [, current, section] = text.split(/^## /m);
  const [heading, ...lines] = section?.split('\n') ?? [];
  return (
    current?.trim() === 'Unreleased' &&
    heading?.startsWith(`${version} (`) &&
    heading.endsWith(')') &&
    z.iso.date().safeParse(heading.slice(version.length + 2, -1)).success &&
    Boolean(lines.join('\n').trim())
  );
}

/** Check the same checkout and merge base as the changed gate, even for
 * exported reviews and full test runs.
 * @param {string} root - Files under review */
export function check(root) {
  const notes = pending(root);
  const base = comparisonBase();
  const paths = new Set(changes(base));
  if (!paths.size) {
    return;
  }
  const old = manifest.parse(JSON.parse(git('show', `${base}:package.json`)));
  const { version } = manifest.parse(
    JSON.parse(read(join(root, 'package.json')))
  );
  if (paths.has(log) || version !== old.version) {
    if (
      version === old.version ||
      !paths.has(log) ||
      notes.size ||
      !released(read(join(root, log)), version)
    ) {
      throw new Error(
        'Only releases edit CHANGELOG.md. Add a .changeset/*.md file or run node scripts/changesets.mjs --release after bumping the version.'
      );
    }
    return;
  }
  const known = new Set(
    git('ls-tree', '-r', '--name-only', '-z', base, '--', folder).split('\0')
  );
  for (const path of known) {
    if (
      path.endsWith('.md') &&
      path !== '.changeset/README.md' &&
      !notes.has(path)
    ) {
      throw new Error(`Only releases consume changesets. Restore ${path}.`);
    }
  }
  if (![...notes.keys()].some(path => !known.has(path) && paths.has(path))) {
    throw new Error(
      'Add a new .changeset/*.md file for this change. See CONTRIBUTING.md.'
    );
  }
}

if (import.meta.main) {
  if (process.argv[2] === '--release') {
    prepare(process.cwd());
  } else if (process.argv[2] === '--check') {
    check(process.env.VESPIARY_GATE_REPO || process.cwd());
  } else {
    throw new Error('Choose --check or --release');
  }
}
