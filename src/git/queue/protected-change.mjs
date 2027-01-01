// Whether the work of an entry changes a protected path. The queue notes it
// while it builds the work. No standing or automatic approval covers work that
// Vespiary started by itself without the note, and the orchestrator approves no
// work without it.

import { posix } from 'node:path';

import { conflict } from '#core/errors.mjs';
import { gaveNoAnswer, git } from '#executor/git.mjs';
import { stepsOf } from '#services/check-steps.mjs';
import {
  repairedTests,
  startedByItself,
} from '#services/queue/self-started.mjs';

import { carried, shownPath, unaskedWork } from './grant-cover.mjs';
import { wordsOf } from './named-files.mjs';
import {
  codeNamedIn,
  isProtectedPath,
  namesCode,
  scriptsOf,
  toolWordsOf,
} from './protected-path.mjs';
import { easedBy, mayHoldTests, weakensTests } from './weakened-tests.mjs';

/** @import { GitOptions } from '#executor/types.d.ts' */
/** @import { Job, Project } from '#services/types.d.ts' */
/** @import { Entry, Lane } from './types.d.ts' */
/** @typedef {{checks:string[][],regenerate:{command:string[]}[]}} Commands */
/** @typedef {{from:string,to:string,commands:string[],unasked:boolean}} Range */

/** @param {Pick<Project,'setupCommand'|'providerOverrides'>} project - Project
 * @param {Commands} policy - Queue requirements
 * @returns {string[]} What runs the project's code to check and land it, the
 * commands of its list of steps for a part or all of a check too */
const commandsOf = (project, { checks, regenerate }) => [
  ...checks.map(command => command.join(' ')),
  ...stepsOf(
    { checks },
    { providerOverrides: project.providerOverrides ?? {} }
  ).steps.flatMap(({ subset, whole }) =>
    [subset, whole].flatMap(argv => (argv ? [argv.join(' ')] : []))
  ),
  ...regenerate.map(rule => rule.command.join(' ')),
  project.setupCommand ?? '',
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

/** Workflows and actions. */
const PIPELINES = [
  ...[
    '.github/workflows/**',
    '.gitea/workflows/**',
    '.forgejo/workflows/**',
    '.circleci/**',
    '.buildkite/**',
    '.woodpecker/**',
    '.gitlab/ci/**',
    '.gitlab-ci.yml',
    '.woodpecker.yml',
    'action.yml',
    'action.yaml',
    'azure-pipelines.yml',
    'bitbucket-pipelines.yml',
    'Jenkinsfile',
  ].map(path => `:(glob,icase)**/${path}`),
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

/** @param {GitOptions} options - Private repo
 * @param {string} commit - Commit
 * @param {string[]} paths - Pathspecs
 * @param {(path:string)=>boolean} [wanted] - Which of those
 * @returns {Promise<{path:string,text:string}[]>} Those files there */
async function filesAt(options, commit, paths, wanted = () => true) {
  const empty = await git(['mktree'], { ...options, input: '' });
  const listed = await changesIn(options, empty.trim(), commit, paths);
  const found = listed.filter(
    ({ modes, path }) => !modes.includes(GITLINK) && wanted(path)
  );
  const texts = await textsOf(
    options,
    found.map(file => file.next)
  );
  return found.map(({ path }, i) => ({ path, text: texts[i] }));
}

const INSTALLED = [':(exclude,glob)**/node_modules/**'];

/** What a script of any `package.json`, a pipeline or the settings of a tool
 * name counts like what a command names, as `npm test` says nothing about the
 * files it runs. Only the text from before the change matters: a change that
 * edits it is protected itself.
 * @param {GitOptions} options - Private repo
 * @param {string} commit - Where the change starts
 * @returns {Promise<string[]>} The scripts and words there */
async function namedIn(options, commit) {
  const manifests = await filesAt(options, commit, MANIFESTS);
  const pipelines = await filesAt(options, commit, PIPELINES);
  const settings = await filesAt(options, commit, INSTALLED, namesCode);
  return [
    ...manifests.flatMap(({ text }) => [
      ...scriptsOf(text),
      ...toolWordsOf(text),
    ]),
    ...pipelines.flatMap(({ text }) => wordsOf(text)),
    ...settings.flatMap(({ path, text }) => codeNamedIn(path, text)),
  ];
}

/** @param {GitOptions} options - Private repo
 * @param {{old:string,next:string,path:string}} change - One changed file
 * @param {{run:string[],unasked:boolean}} judged - What runs the checks, and
 * whether nobody asked for the work, as for a CI repair or a clean-up
 * @returns {Promise<'protected'|'tests'|undefined>} Why a person has to see it */
async function holds(options, { old, next, path }, { run, unasked }) {
  const isManifest = posix.basename(path).toLowerCase() === 'package.json';
  const tests = unasked && mayHoldTests(path);
  if (!isManifest && !tests) {
    return isProtectedPath(path, { commands: run }) ? 'protected' : undefined;
  }
  const before = await textOf(options, old);
  const after = await textOf(options, next);
  const manifest = isManifest ? { before, after } : undefined;
  if (isProtectedPath(path, { commands: run, manifest })) {
    return 'protected';
  }
  return tests && weakensTests(path, before, after) ? 'tests' : undefined;
}

/** Moved files count under both paths.
 * @param {GitOptions} options - Private repo with both commits
 * @param {Range} range - Change to read
 * @returns {Promise<string>} Its first protected path, else its first file with
 * weakened tests, empty without both */
async function firstProtected(options, { from, to, commands, unasked }) {
  const changes = await changesIn(options, from, to);
  const named = await namedIn(options, from);
  const run = [...commands, ...named];
  let weakened = '';
  for (const change of changes) {
    // Another commit of a submodule is other code, under any name.
    if (change.modes.includes(GITLINK)) {
      return change.path;
    }
    const judged = { run, unasked: unasked && !weakened };
    const held = await holds(options, change, judged);
    if (held === 'protected') {
      return change.path;
    }
    if (held) {
      weakened = change.path;
    }
  }
  return weakened;
}

/** A Git that was stopped says nothing about the work, so it is asked again.
 * @param {GitOptions} options - Private repo
 * @param {Range} range - Change to read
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

/** A person approves every repair of tests, so a change that cannot be read
 * only says less.
 * @param {GitOptions} options - Private repo
 * @param {string} from - Where the change starts
 * @param {string} to - Its head
 * @returns {Promise<string|undefined>} The file with the surest sign that it may
 * ask less now, and how */
async function easedIn(options, from, to) {
  try {
    const changes = await changesIn(options, from, to);
    let surest;
    for (const { old, next, path } of changes) {
      if (!mayHoldTests(path)) {
        continue;
      }
      const before = await textOf(options, old);
      const after = await textOf(options, next);
      const sign = easedBy(path, before, after);
      if (sign && (!surest || sign.rank < surest.rank)) {
        surest = { rank: sign.rank, text: `${shownPath(path)} ${sign.how}` };
      }
    }
    return surest?.text;
  } catch (error) {
    if (gaveNoAnswer(error)) {
      throw error;
    }
  }
}

/** Note what the reviewed change of an entry touches, and mark it if Vespiary
 * started it or any work that would land with it, or if it repairs tests.
 * @param {GitOptions} options - Private repo with the reviewed head
 * @param {{lane:Lane,entry:Entry,source:Job,p:Project,policy:Commands}} work - Entry, its job and project */
export async function noteReviewedChange(
  options,
  { lane, entry, source, p, policy }
) {
  delete entry.protectedChange;
  const parts = [entry, ...carried(lane, entry)];
  if (startedByItself(source) || parts.some(part => part.selfStarted)) {
    entry.selfStarted = true;
  }
  if (source.metadata.testRepair || parts.some(part => part.testRepair)) {
    entry.testRepair = true;
    entry.repairedTests = repairedTests([source.metadata, ...parts]);
  }
  if (source.metadata.issueTask || parts.some(part => part.issueTask)) {
    entry.issueTask = true;
  }
  const { head, reviewedBase } = entry;
  const commands = commandsOf(p, policy);
  const unasked = parts.some(unaskedWork);
  const range = { from: String(reviewedBase), to: head, commands, unasked };
  const path = await read(options, range);
  entry.protectedChange = { head, base: reviewedBase, path };
  if (entry.testRepair) {
    entry.protectedChange.eased = await easedIn(options, range.from, head);
  }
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
  try {
    await git(['init', '--bare', '--quiet'], options);
    await git(
      ['fetch', '--quiet', '--no-tags', '--', project.source, from, to],
      options
    );
  } catch (error) {
    // Other work does not wait for this read, which only takes away from
    // what lands without a person.
    if (entry.selfStarted || entry.issueTask || gaveNoAnswer(error)) {
      throw error;
    }
    note.path = null;
    return;
  }
  const commands = commandsOf(project, policy);
  const unasked = Boolean(unaskedWork(entry));
  note.path = await read(options, { from, to, commands, unasked });
  note.candidate = to;
}
