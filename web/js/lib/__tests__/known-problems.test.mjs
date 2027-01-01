import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { problemFiles, problemOf } from '../known-problems.mjs';

const now = 1_700_000_000_000;
const hour = 3_600_000;

/** @param {string} file - Path
 * @param {string} symbol - What failed
 * @param {number} reports - How often
 * @param {number} hours - How long ago
 * @returns {ReturnType<typeof problemOf>} The problem */
const problem = (file, symbol, reports, hours) =>
  problemOf({
    id: `${file}#${symbol}`,
    finding: { location: { file, symbol } },
    reports,
    seenAt: now - hours * hour,
  });

const all = [
  problem('infra/docker/server.ignore', 'allowlist', 1, 30),
  problem('infra/docker/server.ignore', 'notes.ts', 2, 200),
  problem('apps/copy.py', 'open_directory', 9, 48),
  problem('zz.mjs', '"saves the file"', 1, 1),
];
const view = { search: '', seen: '', sort: 'newest', now };
/** @param {Partial<typeof view>} changes - Filters
 * @returns {[string,string[]][]} Files with their problems */
const shown = changes =>
  problemFiles(all, { ...view, ...changes }).map(file => [
    file.name,
    file.problems.map(p => p.name),
  ]);

describe('known problems by file', () => {
  it('says a file once, the newest first', () => {
    assert.deepEqual(shown({}), [
      ['zz.mjs', ['saves the file']],
      ['server.ignore', ['allowlist', 'notes.ts']],
      ['copy.py', ['open_directory']],
    ]);
    const [, docker] = problemFiles(all, view);
    assert.equal(docker.folder, 'infra/docker');
    assert.equal(docker.reports, 3);
    assert.equal(docker.seenAt, now - 30 * hour);
  });

  it('orders by reports and by name', () => {
    assert.deepEqual(
      shown({ sort: 'reported' }).map(([name]) => name),
      ['copy.py', 'server.ignore', 'zz.mjs']
    );
    assert.deepEqual(
      shown({ sort: 'name' }).map(([name]) => name),
      ['copy.py', 'server.ignore', 'zz.mjs']
    );
  });

  it('searches paths and names, and filters by when last seen', () => {
    assert.deepEqual(shown({ search: ' DOCKER/server.ignore#notes ' }), [
      ['server.ignore', ['notes.ts']],
    ]);
    assert.deepEqual(
      shown({ seen: 'day' }).map(([name]) => name),
      ['zz.mjs']
    );
    assert.deepEqual(shown({ seen: 'week' })[1], [
      'server.ignore',
      ['allowlist'],
    ]);
    assert.deepEqual(shown({ search: 'nothing' }), []);
  });

  it('cuts a long path to its end and names a nameless one by its file', () => {
    assert.equal(problem('a.ts', 'x/y/z/note.ts', 1, 0).name, '…/z/note.ts');
    assert.equal(problem('a.ts', 'y/note.ts', 1, 0).name, 'y/note.ts');
    assert.equal(
      problem('a.ts', 'GET /a/b/c fails', 1, 0).name,
      'GET /a/b/c fails'
    );
    assert.equal(problem('src/a.ts', '', 1, 0).name, 'a.ts');
    assert.equal(problem('a.ts', '"cut', 1, 0).name, '"cut');
  });
});
