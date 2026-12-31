import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { checksOf, queueJob, tryLabel } from '../queue-titles.mjs';

const ID = 'j_01mah4qdffn3w8k2v5x7z9';
const BASE = 'a'.repeat(40);
const CHANGE = 'b'.repeat(40);
const QUEUE = 'merge-queue';

const { MERGE_QUEUE_ACTOR } =
  await import('../../../../src/git/queue/constants.mjs');

describe('queueJob', () => {
  it('names every job the merge queue titles after an id or a commit', async () => {
    const folder = join(import.meta.dirname, '../../../../src/git');
    const files = await readdir(folder, { recursive: true });
    const titles = [];
    for (const file of files.filter(
      name => name.endsWith('.mjs') && !name.includes('__tests__')
    )) {
      const text = await readFile(join(folder, file), 'utf8');
      for (const match of text.matchAll(
        /title: `([^`$]+)\$\{(ref|e\.id|job\.id|job\.parentId)(?: \?\? '([^']*)')?\}`/g
      )) {
        titles.push(`${match[1]}${match[2] === 'ref' ? BASE : ID}`);
        // What the title says without the value, such as for a default branch.
        if (match[3]) {
          titles.push(match[1] + match[3]);
        }
      }
      const choice = /title: \(review \? '([^']+)' : '([^']+)'\) \+ e\.id/.exec(
        text
      );
      titles.push(...(choice?.slice(1).map(start => start + ID) ?? []));
    }
    assert.equal(titles.length, 9);
    assert.ok(titles.includes('Check the default branch'));
    for (const title of titles) {
      const { name } = queueJob({ title, createdBy: QUEUE }) ?? {};
      // Queued in the name of whoever asked for the fix.
      if (title.startsWith('Fix integration of ')) {
        assert.equal(name, undefined);
        continue;
      }
      assert.ok(name, title);
      assert.doesNotMatch(name, /j_|[a-f0-9]{7}/);
    }
  });

  it('creates each of them itself, but for the fix someone asks for', async () => {
    const folder = join(import.meta.dirname, '../../../../src/git');
    const fix = await readFile(
      join(folder, 'queue/integration-fix.mjs'),
      'utf8'
    );
    const workers = await readFile(
      join(folder, 'queue/gate-workers.mjs'),
      'utf8'
    );
    assert.match(
      fix,
      /title: `Fix integration of \$\{job\.id\}`[^;]+\{ by: actor \}/s
    );
    assert.match(workers, /queue\.enqueue\(job, MERGE_QUEUE_ACTOR\)/);
    assert.equal(MERGE_QUEUE_ACTOR.by, QUEUE);
  });

  it('keeps the commit of a check and tells agents from commands', () => {
    assert.deepEqual(queueJob({ title: `Check ${BASE}`, createdBy: QUEUE }), {
      name: 'Checks',
      commit: BASE,
      agent: false,
    });
    assert.equal(
      queueJob({ title: `Conflict repair ${ID}`, createdBy: QUEUE })?.agent,
      true
    );
  });

  it('leaves titles of people alone', () => {
    for (const title of [
      'Check: do the SQLite upgrades keep every draft?',
      'Check 9f12ab7',
      `Integrate ${ID} and test it`,
      'Integrate the new parser',
      '',
    ]) {
      assert.equal(queueJob({ title, createdBy: QUEUE }), null, title);
    }
  });

  it('takes no job for one of its own by the title alone', () => {
    for (const title of [
      `Check ${BASE}`,
      `Integrate ${ID}`,
      `Regenerate ${ID}`,
      `Conflict repair ${ID}`,
    ]) {
      for (const createdBy of [
        `job:${ID}`,
        `token:job ${ID}`,
        'token:orchestrator',
        'token:merge-queue',
        'person:pe_01ma4x5v3pxxekvtdmf97q',
        'Merge-Queue',
        null,
        undefined,
      ]) {
        assert.equal(queueJob({ title, createdBy }), null, `${createdBy}`);
      }
    }
  });
});

describe('checksOf', () => {
  const integration = {
    title: `Integrate ${ID}`,
    createdBy: QUEUE,
    baseRef: BASE,
  };

  it('tells the target from the change by the base of an integration', () => {
    const name = checksOf([integration], { target: 'main' });
    assert.equal(name(BASE), 'Checks of main');
    assert.equal(name(CHANGE), 'Checks of the change');
  });

  it('uses the base of the merge queue entry after the target moved', () => {
    const moved = 'c'.repeat(40);
    const name = checksOf([integration], { base: moved, target: 'next' });
    assert.equal(name(moved), 'Checks of next');
  });

  it('takes no base from a job that is only titled like an integration', () => {
    const posed = { ...integration, createdBy: `job:${ID}`, baseRef: CHANGE };
    const name = checksOf([integration, posed], { target: 'main' });
    assert.equal(name(CHANGE), 'Checks of the change');
    assert.equal(checksOf([posed])(CHANGE), 'Checks');
  });

  it('does not guess without a base or a branch name', () => {
    assert.equal(checksOf([])(BASE), 'Checks');
    assert.equal(checksOf([integration])(BASE), 'Checks of the target branch');
  });
});

it('counts tries from the second one on', () => {
  assert.deepEqual([1, 2, 3, 4, 11, 22].map(tryLabel), [
    '',
    '2nd try',
    '3rd try',
    '4th try',
    '11th try',
    '22nd try',
  ]);
});
