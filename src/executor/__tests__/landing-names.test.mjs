import assert from 'node:assert/strict';
import { mkdtempDisposable } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';

import { VespiaryError } from '#core/errors.mjs';

import { git } from '../git.mjs';
import { isContained, mergeReviewed, unlike } from '../landing-rule.mjs';

/** @import {Run} from '../conflict-hunks.mjs' */
/** @typedef {Record<string,string>} Files - Content by path, in Latin-1 */

/** Long enough for Git to recognize it under another name.
 * @param {Record<number,string>} [edits] - New lines by position
 * @returns {string}
 */
const page = (edits = {}) =>
  Array.from({ length: 24 }, (_, i) => `${edits[i] ?? `line ${i}`}\n`).join('');
const link = 'link to elsewhere';

/** The start of a review, what the review showed, the target and what would
 * land. Turning renames off changes none of the results.
 * @type {Record<string,{found:string[],versions:[Files,Files,Files,Files]}>} */
const cases = {
  'takes a file that the work renamed': {
    found: [],
    versions: [{ a: page() }, { b: page() }, { a: page() }, { b: page() }],
  },
  'takes the same rename from both sides': {
    found: [],
    versions: [
      { a: page() },
      { b: page(), c: 'new\n' },
      { b: page() },
      { b: page(), c: 'new\n' },
    ],
  },
  'refuses to bring back a renamed file that the target deleted': {
    found: ['b'],
    versions: [{ a: page() }, { b: page() }, {}, { b: page() }],
  },
  'refuses to leave out a deletion of a file the target renamed': {
    found: ['b'],
    versions: [
      { a: page() },
      { c: 'new\n' },
      { b: page() },
      { b: page(), c: 'new\n' },
    ],
  },
  'refuses a change that Git would put in the new name of a file': {
    found: ['a', 'b'],
    versions: [
      { a: page() },
      { a: page({ 5: 'fix' }) },
      { b: page() },
      { b: page({ 5: 'fix' }) },
    ],
  },
  'takes the lines of a file that both sides changed next to a rename': {
    found: [],
    versions: [
      { a: page(), c: 'a\nz\n' },
      { b: page(), c: 'a\nx\ny\nz\n' },
      { a: page(), c: 'a\nx\nz\n' },
      { b: page(), c: 'a\nx\ny\nz\n' },
    ],
  },
  'refuses a file in the place of a directory of the target': {
    found: ['a', 'a/b'],
    versions: [{ c: 'c\n' }, { c: 'c\n', a: 'a\n' }, { 'a/b': 'b\n' }, {}],
  },
  'refuses a link in the place of a file that both sides changed': {
    found: ['a'],
    versions: [
      { a: page() },
      { a: link },
      { a: page({ 1: 'x' }) },
      { a: link },
    ],
  },
  'takes a file whose name is not UTF-8': {
    found: [],
    versions: [
      {},
      { '\xe4': 'a\n', '\xf6': 'o\n' },
      { b: 'b\n' },
      { b: 'b\n', '\xe4': 'a\n', '\xf6': 'o\n' },
    ],
  },
  'refuses such a file if the target changed one that looks the same': {
    found: ['\uFFFD/b'],
    versions: [
      { '\xe4/a': page() },
      { '\xe4/a': page(), '\xe4/b': 'b\n' },
      { '\xf6/a': page() },
      { '\xf6/a': page(), '\xf6/b': 'b\n' },
    ],
  },
};

/** A repository with a commit for each version.
 * @param {string} home - Empty folder
 * @param {Files[]} versions - Start of the review, reviewed, target, landing
 * @returns {Promise<Run>} Git in it */
const repository = async (home, versions) => {
  const env = {
    PATH: process.env.PATH ?? '',
    HOME: home,
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.org',
  };
  /** @param {string[]} args - Git arguments
   * @param {any} [input] - Standard input
   * @returns {Promise<string>}
   */
  const run = (args, input) => git(args, { cwd: home, env, input });
  await run(['init', '-q', '--bare']);
  const names = ['fork', 'head', 'base', 'result'];
  const stream = versions.flatMap((files, i) => [
    `commit refs/heads/${names[i]}`,
    'committer Test <test@example.org> 0 +0000',
    'data 0',
    ...(i ? ['from refs/heads/fork', 'deleteall'] : []),
    ...Object.entries(files).flatMap(([path, text]) => [
      `M ${text === link ? '120000' : '100644'} inline ${path}`,
      `data ${text.length}`,
      text,
    ]),
    '',
  ]);
  const bytes = Buffer.from(stream.join('\n'), 'latin1');
  await run(['fast-import', '--quiet'], bytes);
  return run;
};

const range = { fork: 'fork', head: 'head', base: 'base' };

for (const renames of ['true', 'false']) {
  for (const [name, { found, versions }] of Object.entries(cases)) {
    it(`${name} (merge.renames ${renames})`, async () => {
      await using home = await mkdtempDisposable(join(tmpdir(), 'vsp-names-'));
      const run = await repository(home.path, versions);
      await run(['config', 'merge.renames', renames]);
      const actual = await unlike(run, { ...range, result: 'result' });
      assert.deepEqual([...actual].toSorted(), found);
    });
  }
}

it('refuses two directories that swapped their files, on which Git before 2.50 crashes', async () => {
  await using home = await mkdtempDisposable(join(tmpdir(), 'vsp-names-'));
  const other = page().replaceAll('line', 'other');
  const run = await repository(home.path, [
    { 'e/b': page(), 'd/a': other },
    { 'e/a': other },
    { 'd/b': page(), 'e/a': `${other}more\n` },
  ]);
  await assert.rejects(mergeReviewed(run, range), { code: 'E_CONFLICT' });
  const contained = await isContained(run, range);
  assert.equal(contained, false);
});

for (const failure of [
  'terminated by SIGABRT',
  "git: merge-ort.c:2938: process_renames: Assertion `source_deleted' failed.",
]) {
  it(`refuses a clean landing if Git has no answer: ${failure}`, async () => {
    await using home = await mkdtempDisposable(join(tmpdir(), 'vsp-names-'));
    const run = await repository(home.path, [
      { a: page() },
      { a: page(), b: 'b\n' },
      { a: page(), c: 'c\n' },
      { a: page(), b: 'b\n', c: 'c\n' },
    ]);
    const landing = { ...range, result: 'result' };
    const clean = await unlike(run, landing);
    assert.deepEqual([...clean], []);
    /** @param {string} detail - How the merge fails
     * @returns {Run} Git that cannot merge */
    const failing = detail => async (args, input) => {
      if (args.includes('merge-tree')) {
        throw new VespiaryError('E_INTERNAL', `git failed: ${detail}`);
      }
      return run(args, input);
    };
    const crashed = await unlike(failing(failure), landing);
    assert.deepEqual([...crashed], ['b']);
    await assert.rejects(mergeReviewed(failing(failure), range), {
      code: 'E_CONFLICT',
      message: 'Reviewed changes conflict with target in b',
    });
    // Trying again can help here, another review cannot.
    const slow = failing('timed out after 1000 ms');
    await assert.rejects(unlike(slow, landing), { code: 'E_INTERNAL' });
    await assert.rejects(mergeReviewed(slow, range), { code: 'E_INTERNAL' });
  });
}
