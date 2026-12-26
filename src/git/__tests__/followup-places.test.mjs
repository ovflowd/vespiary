import assert from 'node:assert/strict';
import { chmod, mkdir, rename, rm, utimes, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { it } from 'node:test';

import { createSourceRepo, git } from '#test/executor.mjs';
import { createTestServices } from '#test/services.mjs';

import { inspectPlaces } from '../followup-places.mjs';

/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import {Site} from '#services/review/followup-upkeep.mjs' */

/** @param {string} dir - Repository
 * @param {Record<string,string|null>} files - Contents, null to delete
 * @returns {Promise<string>}
 */
async function commit(dir, files) {
  for (const [file, text] of Object.entries(files)) {
    if (text === null) {
      await rm(join(dir, file));
    } else {
      await mkdir(dirname(join(dir, file)), { recursive: true });
      await writeFile(join(dir, file), text);
    }
  }
  git(dir, ['add', '-A']);
  git(dir, ['commit', '--quiet', '-m', 'change']);
  return git(dir, ['rev-parse', 'HEAD']).trim();
}

/**
 * @param {string[]} [clone] - Extra clone arguments
 * @returns {Promise<{ source: string; repo: string; head: string; fetch: () => Promise<void>; ask: (values: Partial<Site>) => Promise<any>; [Symbol.asyncDispose](): Promise<void>; }>}
 */
async function fixture(clone = []) {
  const t = await createTestServices();
  const source = await createSourceRepo();
  git(source, ['config', 'uploadpack.allowFilter', 'true']);
  const head = await commit(source, {
    'src/save.mjs': 'export const saveDraft = 1;\n',
    'src/old.mjs': 'export const legacyThing = 1;\n',
    'src/moved.mjs': 'export const movedHelper = 1;\n',
  });
  const project = await t.services.projects.create({
    name: 'demo',
    sourceKind: 'git',
    source: `file://${source}`,
    defaultBranch: 'main',
  });
  const repo = t.paths.repo('demo');
  await mkdir(dirname(repo), { recursive: true });
  git(source, ['clone', '--quiet', ...clone, `file://${source}`, repo]);
  /** Fetch as the next job would, and return when. */
  const fetch = async () => {
    git(repo, ['fetch', '--quiet', 'origin']);
    const answer = join(repo, 'fetch-head');
    await rename(join(repo, '.git', 'FETCH_HEAD'), answer);
    await chmod(answer, 0o600);
    await utimes(answer, 100, 100);
  };
  const ctx = /** @type {ModuleContext} */ (
    /** @type {unknown} */ ({ services: t.services, paths: t.paths })
  );
  /** @param {Partial<Site>} values - Differences
   * @returns {Promise<any>} What the target says */
  const ask = async values => {
    const places = await inspectPlaces(ctx, [
      {
        id: 'one',
        projectId: project.id,
        file: 'src/save.mjs',
        symbol: 'saveDraft',
        head,
        base: null,
        onTarget: true,
        checkedAt: 0,
        seenAt: 1000,
        ...values,
      },
    ]);
    return places.get('one');
  };
  return {
    source,
    repo,
    head,
    fetch,
    ask,
    async [Symbol.asyncDispose]() {
      await t.cleanup();
      await rm(source, { recursive: true, force: true });
    },
  };
}

it('finds what the target no longer has and never guesses', async () => {
  await using t = await fixture();
  const unfetched = await t.ask({});
  assert.equal(unfetched, undefined);
  await commit(t.source, {
    'src/save.mjs': 'export const keep = 1;\n',
    'src/old.mjs': null,
    'src/moved.mjs': null,
    'lib/moved.mjs': 'export const movedHelper = 1;\n',
  });
  await t.fetch();
  const old = { file: 'src/old.mjs' };
  for (const [values, expected] of /** @type {const} */ ([
    [{}, '`saveDraft` is no longer in the code'],
    [
      { ...old, symbol: 'legacyThing' },
      '`legacyThing` is no longer in the code',
    ],
    // Named in words, so only the file can be missing.
    [
      { ...old, symbol: 'the module scope' },
      'src/old.mjs is no longer in the code',
    ],
    [{ symbol: 'the module scope' }, undefined],
    [{ file: 'src/moved.mjs', symbol: 'movedHelper' }, undefined],
    [{ head: 'f'.repeat(40) }, undefined],
    [{ file: 'src/never.mjs', symbol: 'nothing' }, undefined],
    [{ base: 'vespiary/other' }, undefined],
    // Reported after the last fetch.
    [{ seenAt: 200_000 }, undefined],
  ])) {
    const place = await t.ask(values);
    assert.equal(place.gone, expected, JSON.stringify(values));
  }
  const checked = await t.ask({ checkedAt: 200_000 });
  assert.equal(checked, undefined);
});

it('believes the host about the target, not the clone', async () => {
  await using t = await fixture();
  await t.fetch();
  const other = await commit(t.repo, { 'src/save.mjs': null });
  // Jobs write there too.
  git(t.repo, ['update-ref', 'refs/remotes/origin/main', other]);
  const place = await t.ask({});
  assert.deepEqual(place, { landed: false, gone: undefined });
  const pending = await t.ask({ onTarget: false, head: other });
  assert.deepEqual(pending, { landed: false });
});

it('knows a commit merged by hand from one that waits', async () => {
  await using t = await fixture();
  git(t.source, ['checkout', '--quiet', '-b', 'topic']);
  const waiting = await commit(t.source, { 'topic.mjs': '1\n' });
  await t.fetch();
  const pending = await t.ask({ onTarget: false, head: waiting });
  assert.deepEqual(pending, { landed: false });
  git(t.source, ['checkout', '--quiet', 'main']);
  git(t.source, ['merge', '--quiet', '--no-ff', '-m', 'merge', 'topic']);
  await t.fetch();
  const merged = await t.ask({ onTarget: false, head: waiting });
  assert.deepEqual(merged, { landed: true, gone: undefined });
});

it('does not miss code that only a branch has', async () => {
  await using t = await fixture();
  git(t.source, ['checkout', '--quiet', '-b', 'topic']);
  const head = await commit(t.source, {
    'src/save.mjs': null,
    'src/draft/save.mjs': 'export const storeDraft = 1;\n',
  });
  git(t.source, ['checkout', '--quiet', 'main']);
  await commit(t.source, { 'src/old.mjs': null });
  await t.fetch();
  const file = 'src/draft/save.mjs';
  for (const symbol of ['storeDraft', 'the module scope']) {
    const waiting = await t.ask({ head, file, symbol });
    assert.equal(waiting.gone, undefined, symbol);
  }
  const removed = { file: 'src/old.mjs', symbol: 'legacyThing' };
  const before = await t.ask({ head, ...removed });
  assert.equal(before.gone, '`legacyThing` is no longer in the code');
  git(t.source, ['merge', '--quiet', '--no-ff', '-m', 'merge', 'topic']);
  await commit(t.source, { [file]: 'export const keep = 1;\n' });
  await t.fetch();
  const landed = await t.ask({ head, file, symbol: 'storeDraft' });
  assert.equal(landed.gone, '`storeDraft` is no longer in the code');
});

it('does not take files a partial clone never downloaded for missing', async () => {
  await using t = await fixture(['--filter=blob:none', '--no-checkout']);
  await commit(t.source, { 'src/save.mjs': 'export const keep = 1;\n' });
  await t.fetch();
  const place = await t.ask({});
  assert.equal(place.gone, undefined);
});
