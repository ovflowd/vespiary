import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { it } from 'node:test';

import { git as runGit } from '#executor/git.mjs';
import { createSourceRepo, git } from '#test/executor.mjs';

import { MAX_SIGN_BYTES } from '../constants.mjs';
import { seal } from '../seal.mjs';

/** @import { Seal } from '../seal.mjs' */
/** @import { TestContext } from 'node:test' */

const BOT = ['-c', 'user.name=Bot', '-c', 'user.email=bot@example.com'];
const SIGNATURE =
  '-----BEGIN PGP SIGNATURE-----\n\nAAAA\n-----END PGP SIGNATURE-----\n';

/**
 * A repository, and what writes its commits again as Bot.
 *
 * @param {TestContext} t - Cleanup scope
 * @returns {Promise<{ repo: string; base: string; run: (work?: Partial<Seal>, limit?: number) => Promise<Map<string, string>>; commit: (message: string, identity?: string[]) => string; payloads: Buffer<ArrayBufferLike>[]; bytes: (sha: string) => NonSharedBuffer; store: (lines: string[]) => string; at: (name: string) => string; }>} The repository, its base and the runner.
 */
const fixture = async t => {
  const repo = await createSourceRepo();
  t.after(() => rm(repo, { recursive: true, force: true }));
  const env = {
    PATH: process.env.PATH ?? '',
    HOME: repo,
    GIT_NO_REPLACE_OBJECTS: '1',
  };
  /**
   * @param {string} name - Revision
   * @returns {string} The commit's hash.
   */
  const at = name => git(repo, ['rev-parse', name]);
  const base = at('HEAD');
  /** @type {Buffer[]} */
  const payloads = [];
  /** @param {Partial<Seal>} [work] - What differs
   * @param {number} [limit] - The most commits
   * @returns {Promise<Map<string, string>>} The new commit of each old one.
   */
  const run = (work, limit) =>
    seal(
      (args, input) =>
        runGit(args, { cwd: repo, env, input, encoding: 'latin1' }),
      {
        head: at('HEAD'),
        known: [base],
        named: [],
        trusted: true,
        committer: { name: 'Bot', email: 'bot@example.com' },
        sign: async data => {
          payloads.push(data);
          return SIGNATURE;
        },
        check() {},
        ...work,
      },
      limit
    );
  /**
   * @param {string} message - Commit message
   * @param {string[]} [identity] - Who commits
   * @returns {string} The commit's hash.
   */
  const commit = (message, identity = []) => {
    git(repo, [...identity, 'commit', '-q', '--allow-empty', '-m', message]);
    return at('HEAD');
  };
  /**
   * @param {string} sha - Commit
   * @returns {NonSharedBuffer} The commit's hash as bytes.
   */
  const bytes = sha =>
    execFileSync('git', ['cat-file', 'commit', sha], { cwd: repo });
  /**
   * @param {string[]} lines - Of a commit object, in Latin-1
   * @returns {string} The stored commit's hash.
   */
  const store = lines =>
    execFileSync(
      'git',
      ['hash-object', '--literally', '-t', 'commit', '-w', '--stdin'],
      {
        cwd: repo,
        input: Buffer.from(lines.join('\n'), 'latin1'),
        encoding: 'utf8',
      }
    ).trim();
  return { repo, base, run, commit, payloads, bytes, store, at };
};

it('keeps every byte of a message that is not UTF-8, and signs the rest', async t => {
  const { base, run, payloads, bytes, store, at } = await fixture(t);
  const head = store([
    `tree ${at('HEAD^{tree}')}`,
    `parent ${base}`,
    'author J\xf6rg <j@example.com> 1700000000 +0100',
    'committer Agent <agent@example.com> 1700000060 +0100',
    'gpgsig -----BEGIN SSH SIGNATURE-----',
    ' of somebody else',
    ' -----END SSH SIGNATURE-----',
    'gpgsig-sha256 of somebody else',
    'encoding ISO-8859-1',
    '',
    'Gr\xfc\xdfe\n\ngpgsig in the message stays\n',
  ]);
  const written = await run({ head });
  const final = bytes(String(written.get(head))).toString('latin1');
  assert.equal(
    final,
    [
      `tree ${at('HEAD^{tree}')}`,
      `parent ${base}`,
      'author J\xf6rg <j@example.com> 1700000000 +0100',
      'committer Bot <bot@example.com> 1700000060 +0100',
      'encoding ISO-8859-1',
      'gpgsig -----BEGIN PGP SIGNATURE-----',
      ' ',
      ' AAAA',
      ' -----END PGP SIGNATURE-----',
      '',
      'Gr\xfc\xdfe\n\ngpgsig in the message stays\n',
    ].join('\n')
  );
  assert.equal(
    payloads[0].toString('latin1'),
    final.replace(/^gpgsig -[\s\S]*?END PGP SIGNATURE-----\n/m, '')
  );
});

it('changes nothing that already is as an unsigned profile wants it', async t => {
  const { base, run, commit, at } = await fixture(t);
  const first = commit('first', BOT);
  const second = commit('second');
  // Another node can have noted a commit that is not in this repository.
  const known = [base, 'f'.repeat(40)];
  const written = await run({ sign: null, known });
  assert.deepEqual([...written.keys()], [second]);
  assert.equal(at(`${written.get(second)}^`), first);
});

it('believes a name of the repository only about commits of others, unless it was just fetched', async t => {
  const { repo, base, run, commit, store, at } = await fixture(t);
  const own = commit('own', BOT);
  git(repo, ['checkout', '-q', '-b', 'newer', base]);
  commit('from main', ['-c', 'user.name=Somebody']);
  const newer = store([
    `tree ${at('HEAD^{tree}')}`,
    `parent ${at('HEAD')}`,
    'author Bot <bot@example.com> 1700000000 +0000',
    'committer Bot <bot@example.com> 1700000000 +0000',
    'gpgsig -----BEGIN SSH SIGNATURE-----',
    '',
    'final commit of another job\n',
  ]);
  git(repo, ['reset', '-q', '--hard', newer]);
  git(repo, ['checkout', '-q', 'main']);
  git(repo, [...BOT, 'merge', '-q', '--no-edit', 'newer']);
  const head = at('HEAD');
  const claims = { named: [own, newer], trusted: false };
  const written = await run(claims);
  assert.deepEqual([...written.keys()], [own, head]);
  assert.equal(
    git(repo, ['log', '-1', '--format=%P', String(written.get(head))]),
    `${written.get(own)} ${newer}`
  );
  const fetched = await run({ ...claims, trusted: true });
  assert.deepEqual([...fetched.keys()], [head]);
});

it('does not sign a commit whose parents are hidden', async t => {
  const { repo, run, commit, payloads } = await fixture(t);
  commit('of another repository');
  const head = commit('work');
  await writeFile(join(repo, '.git', 'shallow'), `${head}\n`);
  await assert.rejects(run(), /history of commit \w+ is incomplete/);
  assert.equal(payloads.length, 0);
});

it('finds a draft that a forged commit-graph calls known', async t => {
  const { repo, base, run, commit } = await fixture(t);
  const draft = commit('draft');
  const head = commit('work');
  git(repo, ['commit-graph', 'write', '--reachable']);
  const file = join(repo, '.git', 'objects', 'info', 'commit-graph');
  const graph = await readFile(file);
  /**
   * @param {string} id - Chunk
   * @returns {number} The offset of the chunk.
   */
  const chunk = id => graph.readUInt32BE(graph.indexOf(id) + 8);
  /**
   * @param {string} sha - Commit
   * @returns {number} The commit's position in the graph.
   */
  const place = sha =>
    (graph.indexOf(Buffer.from(sha, 'hex'), chunk('OIDL')) - chunk('OIDL')) /
    20;
  // Each entry is a tree, two parents and dates.
  graph.writeUInt32BE(place(draft), chunk('CDAT') + place(base) * 36 + 20);
  await rm(file, { force: true });
  await writeFile(file, graph);
  const found = git(repo, ['rev-list', '--topo-order', 'HEAD', `^${base}`]);
  assert.equal(found, head);
  const written = await run();
  assert.deepEqual([...written.keys()], [draft, head]);
});

it('writes a commit again that Git would refuse to create', async t => {
  const { base, run, bytes, store, at } = await fixture(t);
  const [tree, parent, author] = [
    `tree ${at('HEAD^{tree}')}`,
    `parent ${base}`,
    'author Old <old@example.com 1100000000 +0000',
  ];
  const old = 'committer Old <old@example.com 1100000000 +0000';
  const head = store([tree, parent, author, old, '']);
  const written = await run({ head });
  const final = bytes(String(written.get(head))).toString();
  assert.equal(
    final.replace(/^gpgsig [\s\S]*/m, ''),
    [
      tree,
      parent,
      author,
      'committer Bot <bot@example.com> 1100000000 +0000',
      '',
    ].join('\n')
  );
});

it('names the signature after the hash of the repository', async t => {
  const { repo, run, commit, bytes, at } = await fixture(t);
  await rm(join(repo, '.git'), { recursive: true });
  git(repo, ['init', '-q', '-b', 'main', '--object-format=sha256']);
  commit('first');
  const base = at('HEAD');
  const head = commit('work');
  const written = await run({ known: [base] });
  assert.match(
    bytes(String(written.get(head))).toString(),
    /^gpgsig-sha256 -/m
  );
});

it('refuses too many commits before it signs any, also those it finds by looking', async t => {
  const { run, commit, payloads, at } = await fixture(t);
  const commits = ['one', 'two', 'three'].map(name => commit(name, BOT));
  const refused = { code: 'E_CONFLICT', message: /more than 2 commits/ };
  await assert.rejects(run({}, 2), refused);
  assert.equal(payloads.length, 0);
  const claims = { named: [at('HEAD')], trusted: false };
  await assert.rejects(run(claims, 2), refused);
  assert.equal(payloads.length, 2);
  const written = await run(claims, 3);
  assert.deepEqual([...written.keys()], commits);
});

it('refuses a commit that is too large before it signs any', async t => {
  const { run, commit, payloads, store, at } = await fixture(t);
  commit('small');
  const head = store([
    `tree ${at('HEAD^{tree}')}`,
    `parent ${at('HEAD')}`,
    'author Agent <agent@example.com> 1700000000 +0000',
    'committer Agent <agent@example.com> 1700000000 +0000',
    '',
    'x'.repeat(MAX_SIGN_BYTES),
  ]);
  await assert.rejects(run({ head }), {
    code: 'E_CONFLICT',
    message: `Commit ${head} is larger than 512 KiB, the most Vespiary signs`,
  });
  assert.equal(payloads.length, 0);
});

it('stops between two commits once nobody waits for them', async t => {
  const { run, commit, payloads } = await fixture(t);
  commit('one');
  commit('two');
  /** Stops after the first signature. */
  const check = () => {
    if (payloads.length) {
      throw new Error('cancelled');
    }
  };
  await assert.rejects(run({ check }), /cancelled/);
  assert.equal(payloads.length, 1);
});

it('says when the signature is what failed', async t => {
  const { run, commit } = await fixture(t);
  commit('work');
  const away = new Error('connect ENOENT sign.sock');
  await assert.rejects(run({ sign: () => Promise.reject(away) }), {
    code: 'E_UNAVAILABLE',
    message: 'could not sign the commits: connect ENOENT sign.sock',
  });
});

/**
 * @param {string} body - A message
 * @returns {string} It, marked
 */
const reword = body => `${body}reworded\n`;

it('rewords drafts only, never a signed or claimed commit', async t => {
  const { base, run, commit, bytes, at } = await fixture(t);
  const own = ['-c', 'user.name=Bot', '-c', 'user.email=bot@example.com'];
  const claimed = commit('claimed');
  const draft = commit('draft', own);
  const written = await run({
    known: [base],
    named: [claimed],
    trusted: false,
    sign: null,
    reword,
  });
  assert.equal(written.has(claimed), false);
  const final = String(written.get(draft));
  assert.match(bytes(final).toString(), /\n\ndraft\nreworded\n$/);

  const signed = await run({ head: at(claimed), reword: undefined });
  const kept = String(signed.get(claimed));
  // Signed again as it is, so it comes out as the same commit.
  const again = await run({ head: kept, reword });
  assert.deepEqual([...again], [[kept, kept]]);
});
