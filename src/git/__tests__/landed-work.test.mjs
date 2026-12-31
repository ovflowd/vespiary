import assert from 'node:assert/strict';
import {
  access,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { it } from 'node:test';

import { dropJail, JailError, useJail } from '#executor/git-jail/index.mjs';
import { git } from '#executor/git.mjs';
import { sandboxProblem, useTestJail } from '#test/git-jail.mjs';
import { createTestServices } from '#test/services.mjs';

import { onTarget, SIGHTINGS } from '../branches/plan.mjs';
import { inspectLanded } from '../landed-work.mjs';
import { digest } from '../queue/policy.mjs';

/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { TestServices } from '#test/types.d.ts' */

/**
 * @param {TestServices} t - Scratch home
 * @returns {Promise<{ cwd: string; run: (...args: string[]) => Promise<string>; commit: (parent: string, files: Record<string, string>) => Promise<string>; fetched: (tip: string, branch?: string) => Promise<void>; look: (...heads: string[]) => Promise<boolean[]>; waiting: ({ baseRef, branch }: { baseRef: string; branch: string; }, metadata: { commit: string; baseCommit: string; }) => Promise<string>; pass: (id: string) => Promise<string | null | undefined>; }>}
 */
async function clone(t) {
  const env = {
    PATH: process.env.PATH ?? '',
    HOME: t.paths.home,
    GIT_AUTHOR_NAME: 'Author',
    GIT_AUTHOR_EMAIL: 'author@example.org',
    GIT_COMMITTER_NAME: 'Author',
    GIT_COMMITTER_EMAIL: 'author@example.org',
  };
  const project = await t.services.projects.create({
    name: 'demo',
    sourceKind: 'git',
    source: 'https://example.org/org/demo.git',
    defaultBranch: 'main',
  });
  const cwd = t.paths.repo(project.name);
  await mkdir(cwd, { recursive: true });
  /**
   * @param {string[]} args - Command in the clone
   * @returns {Promise<string>}
   */
  const run = async (...args) => {
    const out = await git(args, { cwd, env });
    return out.trim();
  };
  await run('init', '-q', '-b', 'work');
  /** @param {string} parent - Commit to build on, or nothing for the first
   * @param {Record<string,string>} files - New contents
   * @returns {Promise<string>} New commit */
  async function commit(parent, files) {
    if (parent) {
      await run('checkout', '-q', '--detach', parent);
    }
    for (const [name, text] of Object.entries(files)) {
      await mkdir(dirname(join(cwd, name)), { recursive: true });
      await writeFile(join(cwd, name), text);
      await run('add', name);
    }
    await run('commit', '-q', '-m', 'change');
    return run('rev-parse', 'HEAD');
  }
  /** @type {Map<string,string>} */
  const hosted = new Map();
  /** @param {string} tip - What the last fetch saw
   * @param {string} [branch] - Where */
  async function fetched(tip, branch = 'main') {
    await run('update-ref', `refs/remotes/origin/${branch}`, tip);
    hosted.set(branch, tip);
    const lines = [...hosted].map(
      ([name, id]) =>
        `${id}\tnot-for-merge\tbranch '${name}' of https://example.org/org/demo\n`
    );
    const file = join(cwd, 'fetch-head');
    await writeFile(file, lines.join(''), { mode: 0o600 });
  }
  const ctx = /** @type {ModuleContext} */ (/** @type {unknown} */ (t));
  /**
   * @param {string[]} heads - Commits to look for
   * @returns {Promise<boolean[]>}
   */
  async function look(...heads) {
    const sites = [];
    for (const head of heads) {
      const id = await waiting(
        { baseRef: 'main', branch: 'topic' },
        { commit: head, baseCommit: '' }
      );
      sites.push({ id, head, projectId: project.id, branches: ['topic'] });
    }
    const found = await inspectLanded(ctx, sites);
    return sites.map(({ id }) => found.has(id));
  }
  /** Finished work whose review loop waits for the owner.
   * @param {{baseRef:string,branch:string}} refs - Start and branch of its job
   * @param {{commit:string,baseCommit:string}} metadata - What it changed
   * @returns {Promise<string>}
   */
  async function waiting({ baseRef, branch }, metadata) {
    const { id } = await t.services.queue.enqueue(
      { project: project.id, title: 'work', prompt: 'x', baseRef, branch },
      { by: 'test' }
    );
    await t.store.run(
      "UPDATE jobs SET state='succeeded', metadata=?, review_status='needs owner', review_data=? WHERE id=?",
      [
        JSON.stringify(metadata),
        JSON.stringify({ workId: id, history: [] }),
        id,
      ]
    );
    return id;
  }
  /** @param {string} id - Loop
   * @returns {Promise<string|null|undefined>} Its state after a pass */
  async function pass(id) {
    await t.services.reviews.endFinished(sites => inspectLanded(ctx, sites));
    const { autopilot } = await t.services.jobs.get(id);
    return autopilot?.status;
  }
  return { cwd, run, commit, fetched, look, waiting, pass };
}

it('finds work that somebody squashed into the target by hand', async () => {
  await using t = await createTestServices();
  const { commit, fetched, look } = await clone(t);
  const base = await commit('', { a: '1\n2\n3\n', b: 'b\n' });
  const first = await commit(base, { a: '1\ntwo\n3\n' });
  const work = await commit(first, { c: 'c\n' });
  const open = await commit(base, { d: 'd\n' });
  const part = await commit(base, { b: 'bee\n', e: 'e\n' });
  await fetched(base);
  const missing = 'f'.repeat(40);
  const before = await look(work, open, part, missing);
  assert.deepEqual(before, [false, false, false, false]);

  const squash = await commit(base, {
    a: '1\ntwo\n3\n',
    b: 'bee\n',
    c: 'c\n',
  });
  await fetched(squash);
  const after = await look(work, open, part, missing);
  assert.deepEqual(after, [true, false, false, false]);

  const reverted = await commit(squash, { a: '1\n2\n3\n' });
  await fetched(reverted);
  const undone = await look(work);
  assert.deepEqual(undone, [false]);
});

it('retries a failed landing comparison against the same target', async () => {
  await using t = await createTestServices();
  const { cwd, commit, fetched, look } = await clone(t);
  const base = await commit('', { a: '1\n' });
  const work = await commit(base, { a: '2\n' });
  const tip = await commit(work, { b: 'new\n' });
  await fetched(tip);
  const object = join(cwd, '.git/objects', tip.slice(0, 2), tip.slice(2));
  const hidden = join(t.paths.home, 'hidden-tip');
  await rename(object, hidden);
  const before = await look(work);
  assert.deepEqual(before, [false]);
  await rename(hidden, object);
  const after = await look(work);
  assert.deepEqual(after, [true]);
});

it('gives no answer when Git cannot merge, instead of failing', async () => {
  await using t = await createTestServices();
  const { cwd, run, commit } = await clone(t);
  const base = await commit('', { a: '1\n2\n3\n' });
  const work = await commit(base, { a: 'one\n2\n3\n' });
  const tip = await commit(base, { a: '1\n2\nthree\n' });
  // Only the merge itself reads the contents.
  const blob = await run('rev-parse', `${base}:a`);
  const object = join(cwd, '.git/objects', blob.slice(0, 2), blob.slice(2));
  await rm(object, { force: true });
  const env = { PATH: process.env.PATH ?? '', HOME: t.paths.home };
  const reason = await onTarget({ cwd, env }, tip, work);
  assert.equal(reason, null);
});

it('lets no commit it cannot compare hold up the others', async () => {
  await using t = await createTestServices();
  const { commit, fetched, look } = await clone(t);
  const work = await commit('', { a: '1\n' });
  await fetched(work);
  // As many as one pass compares, as of commits that another node holds.
  const absent = Array.from({ length: 20 }, (_, i) =>
    (i + 1).toString(16).padStart(40, '0')
  );
  const first = await look(...absent, work);
  assert.equal(first.at(-1), false);
  const second = await look(...absent, work);
  assert.equal(second.at(-1), true);
});

it('believes the host about the target, not the clone', async () => {
  await using t = await createTestServices();
  const { run, commit, fetched, look } = await clone(t);
  const base = await commit('', { a: '1\n' });
  const work = await commit(base, { a: 'work\n' });
  await fetched(base);
  // Jobs write there too.
  await run('update-ref', 'refs/remotes/origin/main', work);
  const found = await look(work);
  assert.deepEqual(found, [false]);
});

it('compares in the sandbox of Git where jobs have a user of their own', async test => {
  await using t = await createTestServices();
  const { commit, fetched, look } = await clone(t);
  const work = await commit('', { a: '1\n' });
  await fetched(work);
  const program = join(t.paths.home, 'sandbox');
  await writeFile(program, '#!/bin/sh\necho "$*" >>"$0.log"\nexit 126\n', {
    mode: 0o700,
  });
  useJail(t.paths, program);
  test.after(() => dropJail(t.paths));
  await assert.rejects(look(work), JailError);
  const started = await readFile(`${program}.log`, 'utf8');
  assert.match(started, / cat-file -t /);
});

it('sees only the objects of the clone there', async test => {
  await using t = await createTestServices();
  const missing = await sandboxProblem(t.paths);
  if (missing) {
    test.skip(missing);
    return;
  }
  const { cwd, run, commit, fetched, look } = await clone(t);
  const base = await commit('', { a: '1\n' });
  const tip = await commit(base, { a: '2\n' });
  await fetched(tip);
  /**
   * @param {string} message - Of a commit with the change of the target
   * @returns {Promise<string>}
   */
  const same = message =>
    run('commit-tree', `${tip}^{tree}`, '-p', base, '-m', message);
  const inClone = await same('here');
  // The first two characters name the folder, which nothing else may be in.
  const objects = join(cwd, '.git/objects');
  const taken = await readdir(objects);
  let elsewhere = '';
  for (let i = 0; !elsewhere; i++) {
    const id = await same(`elsewhere ${i}`);
    if (!taken.includes(id.slice(0, 2))) {
      elsewhere = id;
    }
  }
  const own = join(t.paths.home, 'own');
  await mkdir(own, { mode: 0o700 });
  const folder = join(objects, elsewhere.slice(0, 2));
  await rename(folder, join(own, 'objects'));
  await symlink(join(own, 'objects'), folder);
  await useTestJail(t.paths);
  test.after(() => dropJail(t.paths));
  const found = await look(inClone, elsewhere);
  assert.deepEqual(found, [true, false]);
});

it('runs nothing from the settings of the clone and leaves no objects in it', async () => {
  await using t = await createTestServices();
  const { cwd, run, commit, fetched, look } = await clone(t);
  const base = await commit('', { a: '1\n', '.gitattributes': 'a merge=x\n' });
  const work = await commit(base, { a: 'work\n', b: 'b\n' });
  const tip = await commit(base, { a: 'other\n' });
  await fetched(tip);
  const mark = join(t.paths.home, 'ran');
  await run('config', 'merge.x.driver', `touch ${mark}`);
  await run('checkout', '-q', 'work');
  const before = await run('count-objects', '-v');
  const found = await look(work);
  assert.deepEqual(found, [false]);
  await assert.rejects(access(mark));
  const after = await run('count-objects', '-v');
  assert.equal(after, before);
  assert.ok(cwd);
  const left = await readdir(t.paths.home);
  assert.ok(!left.some(name => name.startsWith('landed-')));
});

for (const target of [
  'own branch',
  'pinned commit',
  'pinned commit with a parent targeting main',
  'pinned commit matching the parent tip on main',
  'pinned commit with a verified release target',
  'pinned tag',
  'pinned tag with a parent targeting main',
  'missing branch',
  'explicit branch',
]) {
  it(`requires a verified target for both landing and staleness with ${target}`, async () => {
    await using t = await createTestServices();
    const { commit, fetched, waiting } = await clone(t);
    const base = await commit('', { file: 'before\n' });
    const head = await commit(base, { file: 'ours\n' });
    const tip = await commit(base, { file: 'theirs\n' });
    const ref = {
      'own branch': 'topic',
      'pinned commit': base,
      'pinned commit with a parent targeting main': base,
      'pinned commit matching the parent tip on main': base,
      'pinned commit with a verified release target': base,
      'pinned tag': 'refs/tags/release',
      'pinned tag with a parent targeting main': 'refs/tags/release',
      'missing branch': 'missing',
      'explicit branch': 'main',
    }[target];
    assert.ok(ref);
    let parent;
    if (target.includes('parent') || target.includes('verified')) {
      parent = await waiting(
        { baseRef: 'main', branch: 'parent' },
        { commit: target.includes('matching') ? base : tip, baseCommit: base }
      );
    }
    const id = await waiting(
      { baseRef: ref, branch: 'topic' },
      { commit: head, baseCommit: base }
    );
    const { projectId } = await t.services.jobs.get(id);
    if (parent) {
      await t.store.run(
        'UPDATE jobs SET parent_id=?,checked_out_base=? WHERE id=?',
        [parent, target.includes('verified') ? 'release' : null, id]
      );
      await fetched(base, 'release');
    }
    const site = { id, projectId, branches: ['topic'], head };
    const ctx = /** @type {ModuleContext} */ (/** @type {unknown} */ (t));
    await fetched(head, 'topic');
    await fetched(tip);
    const stale = new Set();
    const conflicted = await inspectLanded(ctx, [site], stale);
    assert.equal(conflicted.has(id), false);
    assert.equal(stale.has(id), target === 'explicit branch');
    await fetched(head);
    if (target.includes('verified')) {
      await fetched(head, 'release');
    }
    const landed = await inspectLanded(ctx, [site]);
    assert.equal(
      landed.has(id),
      target === 'explicit branch' || target.includes('verified')
    );
  });
}

it('looks for stacked work on the target of the work below it', async () => {
  await using t = await createTestServices();
  const { commit, fetched, waiting, pass } = await clone(t);
  const base = await commit('', { a: '1\n' });
  const lower = await commit(base, { a: 'one\n' });
  const upper = await commit(lower, { b: 'b\n' });
  await fetched(base);
  await fetched(base, 'next');
  const below = await waiting(
    { baseRef: 'origin/next', branch: 'below' },
    { commit: lower, baseCommit: base }
  );
  const branch = `vespiary/${below}`;
  await t.store.run(
    "UPDATE jobs SET branch=?, checked_out_base='next' WHERE id=?",
    [branch, below]
  );
  await fetched(upper, branch);
  const id = await waiting(
    { baseRef: branch, branch: 'above' },
    { commit: upper, baseCommit: lower }
  );
  await t.store.run('UPDATE jobs SET checked_out_base=? WHERE id=?', [
    branch,
    id,
  ]);
  const open = await pass(id);
  assert.equal(open, 'needs owner');
  await fetched(upper, 'next');
  const landed = await pass(id);
  assert.equal(landed, 'stopped');
});

it('keeps literal origin/ branches distinct and leaves ambiguous checkouts open', async () => {
  await using t = await createTestServices();
  const { commit, fetched, waiting, pass } = await clone(t);
  const base = await commit('', { a: '1\n' });
  const work = await commit(base, { a: '2\n' });
  const id = await waiting(
    { baseRef: 'origin/next', branch: 'topic' },
    { commit: work, baseCommit: base }
  );
  await fetched(work, 'next');
  const ambiguous = await pass(id);
  assert.equal(ambiguous, 'needs owner');
  await t.store.run(
    "UPDATE jobs SET checked_out_base='origin/next' WHERE id=?",
    [id]
  );
  const literalOpen = await pass(id);
  assert.equal(literalOpen, 'needs owner');
  await fetched(work, 'origin/next');
  const literalLanded = await pass(id);
  assert.equal(literalLanded, 'stopped');
});

it('uses an exact host sighting on a primary with no clone, only after the review', async () => {
  await using t = await createTestServices();
  const project = await t.services.projects.create({
    name: 'demo',
    sourceKind: 'git',
    source: 'https://example.org/org/demo.git',
    defaultBranch: 'main',
  });
  const { id } = await t.services.queue.enqueue(
    { project: project.id, title: 'work', prompt: 'edit', branch: 'topic' },
    { by: 'test' }
  );
  const ctx = /** @type {ModuleContext} */ (/** @type {unknown} */ (t));
  const head = 'a'.repeat(40);
  const site = { id, projectId: project.id, branches: ['topic'], head };
  const key = digest(JSON.stringify([project.id, project.source]));
  const now = t.clock.now();
  for (const [target, at, sha] of /** @type {const} */ ([
    ['other', now, head],
    ['main', now - 1, head],
    ['main', now, 'other'],
    ['main', now, head],
  ])) {
    await t.services.kv.set(SIGHTINGS, key, { topic: { target, sha, at } });
    const landed = await inspectLanded(ctx, [site]);
    assert.equal(
      landed.has(id),
      target === 'main' && at === now && sha === head
    );
  }
});

it('distinguishes a stale review from landed work and forgets the conflict when the target moves', async () => {
  await using t = await createTestServices();
  const { commit, fetched, waiting } = await clone(t);
  const base = await commit('', { file: 'before\n' });
  const head = await commit(base, { file: 'ours\n' });
  const tip = await commit(base, { file: 'theirs\n' });
  const id = await waiting(
    { baseRef: 'main', branch: 'topic' },
    { commit: head, baseCommit: base }
  );
  const { projectId } = await t.services.jobs.get(id);
  const site = { id, projectId, branches: ['topic'], head };
  const ctx = /** @type {ModuleContext} */ (/** @type {unknown} */ (t));
  for (const target of [tip, tip, head]) {
    await fetched(target);
    const stale = new Set();
    const landed = await inspectLanded(ctx, [site], stale);
    assert.equal(stale.has(id), target === tip);
    assert.equal(landed.has(id), target === head);
  }
});
