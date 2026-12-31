// Whether work that Vespiary started by itself changes a protected path. The
// queue notes it on the entry while it builds the work, and no standing or
// automatic approval covers such an entry without the note.

import { posix } from 'node:path';

import { conflict } from '#core/errors.mjs';
import { gaveNoAnswer, git } from '#executor/git.mjs';
import { startedByItself } from '#services/queue/self-started.mjs';

import { carried } from './grant-cover.mjs';
import { isProtectedPath, scriptsOf } from './protected-path.mjs';

/** @import { GitOptions } from '#executor/types.d.ts' */
/** @import { Job, Project } from '#services/types.d.ts' */
/** @import { Entry, Lane } from './types.d.ts' */
/** @typedef {{checks:string[][],regenerate:{command:string[]}[]}} Commands */

/** @param {Pick<Project,'setupCommand'>} project - Project
 * @param {Commands} policy - Queue requirements
 * @returns {string[]} What runs the project's code to check and land it */
const commandsOf = ({ setupCommand }, { checks, regenerate }) => [
  ...checks.flat(),
  ...regenerate.flatMap(rule => rule.command),
  setupCommand ?? '',
];

/** @param {GitOptions} options - Private repo
 * @param {string} id - Blob, all zeros for none
 * @returns {Promise<string|undefined>} Its text */
const textOf = async (options, id) => {
  if (/^0+$/.test(id)) {
    return;
  }
  const text = await git(['cat-file', 'blob', id], options);
  return text;
};

/** A submodule in a tree: the commit of another repository. */
const GITLINK = '160000';

const MANIFESTS = [
  ':(glob,icase)**/package.json',
  ':(exclude,glob)**/node_modules/**',
];

/** @param {GitOptions} options - Private repo
 * @param {string} from - Commit or tree
 * @param {string} to - Commit
 * @param {string[]} [paths] - Only these
 * @returns {Promise<{modes:string[],old:string,next:string,path:string}[]>} What
 * differs, a moved file under both paths, also submodules that a setting hides */
async function changesIn(options, from, to, paths = []) {
  const args = [
    'diff-tree',
    '-r',
    '--no-renames',
    '--raw',
    '--no-abbrev',
    '-z',
  ];
  const output = await git(
    [...args, '--ignore-submodules=none', from, to, '--', ...paths],
    options
  );
  const fields = output.split('\0');
  const changes = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [mode, other, old, next] = fields[i].slice(1).split(' ');
    changes.push({ modes: [mode, other], old, next, path: fields[i + 1] });
  }
  return changes;
}

/** @param {GitOptions} options - Private repo
 * @param {string[]} ids - Blobs
 * @returns {Promise<string[]>} Their texts, read with one Git process */
async function textsOf(options, ids) {
  if (!ids.length) {
    return [];
  }
  // One character for each byte, as the sizes count them.
  const raw = await git(['cat-file', '--batch'], {
    ...options,
    encoding: 'latin1',
    input: `${ids.join('\n')}\n`,
  });
  let at = 0;
  return ids.map(id => {
    const start = raw.indexOf('\n', at) + 1;
    const [, type, size] = raw.slice(at, start).trim().split(' ');
    if (type !== 'blob') {
      throw conflict(`cannot read ${id}`);
    }
    const end = start + Number(size);
    at = end + 1;
    return Buffer.from(raw.slice(start, end), 'latin1').toString();
  });
}

/** What a script of any `package.json` names counts like what a command names,
 * as `npm test` says nothing about the files it runs. Only the scripts from
 * before the change matter: a change that edits one is protected itself.
 * @param {GitOptions} options - Private repo
 * @param {string} commit - Where the change starts
 * @returns {Promise<string[]>} The scripts there */
async function scriptsIn(options, commit) {
  const empty = await git(['mktree'], { ...options, input: '' });
  const manifests = await changesIn(options, empty.trim(), commit, MANIFESTS);
  const texts = await textsOf(
    options,
    manifests.map(manifest => manifest.next)
  );
  return texts.flatMap(scriptsOf);
}

/** Moved files count under both paths.
 * @param {GitOptions} options - Private repo with both commits
 * @param {{from:string,to:string,commands:string[]}} range - Change to read
 * @returns {Promise<string>} Its first protected path, empty if it has none */
async function firstProtected(options, { from, to, commands }) {
  const changes = await changesIn(options, from, to);
  const scripts = await scriptsIn(options, from);
  const run = [...commands, ...scripts];
  for (const { modes, old, next, path } of changes) {
    // Another commit of a submodule is other code, under any name.
    if (modes.includes(GITLINK)) {
      return path;
    }
    let manifest;
    if (posix.basename(path).toLowerCase() === 'package.json') {
      const before = await textOf(options, old);
      const after = await textOf(options, next);
      manifest = { before, after };
    }
    if (isProtectedPath(path, { commands: run, manifest })) {
      return path;
    }
  }
  return '';
}

/** A Git that was stopped says nothing about the work, so it is asked again.
 * @param {GitOptions} options - Private repo
 * @param {{from:string,to:string,commands:string[]}} range - Change to read
 * @returns {Promise<string|null>} As `firstProtected`, null if unreadable */
const read = async (options, range) => {
  try {
    const path = await firstProtected(options, range);
    return path;
  } catch (error) {
    if (gaveNoAnswer(error)) {
      throw error;
    }
    return null;
  }
};

/** Note what the reviewed change of an entry touches, if Vespiary started it or
 * any work that would land with it.
 * @param {GitOptions} options - Private repo with the reviewed head
 * @param {{lane:Lane,entry:Entry,source:Job,p:Project,policy:Commands}} work - Entry, its job and project */
export async function noteReviewedChange(
  options,
  { lane, entry, source, p, policy }
) {
  delete entry.protectedChange;
  const parts = [entry, ...carried(lane, entry)];
  if (!startedByItself(source) && !parts.some(part => part.selfStarted)) {
    return;
  }
  entry.selfStarted = true;
  const { head, reviewedBase } = entry;
  const commands = commandsOf(p, policy);
  const range = { from: String(reviewedBase), to: head, commands };
  const path = await read(options, range);
  entry.protectedChange = { head, base: reviewedBase, path };
}

/** A candidate can differ from the reviewed change: where the target moved a
 * file, the change follows it, maybe into a protected place.
 * @param {GitOptions} options - Private repo
 * @param {{entry:Entry,project:Project,policy:Commands}} work - Entry with a candidate */
export async function noteCandidateChange(options, { entry, project, policy }) {
  const note = entry.protectedChange;
  if (note?.path !== '') {
    return;
  }
  const from = String(entry.base);
  const to = String(entry.candidate);
  await git(['init', '--bare', '--quiet'], options);
  await git(
    ['fetch', '--quiet', '--no-tags', '--', project.source, from, to],
    options
  );
  const commands = commandsOf(project, policy);
  note.path = await read(options, { from, to, commands });
}
