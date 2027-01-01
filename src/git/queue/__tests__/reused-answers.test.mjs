// The queue asks Git fewer questions by using an answer for the next one too.
// Each test here changes something in between that such an answer must not hide.

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import {
  chmod,
  mkdir,
  readFile,
  rename,
  rm,
  truncate,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';

import { MINUTE_MS } from '#core/constants.mjs';
import { runCommand } from '#core/process.mjs';
import { git, gitTry, runGit } from '#executor/git.mjs';
import { isContained, mergeReviewed } from '#executor/landing-rule.mjs';
import { sharedVersion } from '#executor/shared-version.mjs';
import { createTestServices } from '#test/services.mjs';

import { fastForward } from '../fast-forward.mjs';
import { fetchHistory } from '../land.mjs';
import { processProject } from '../processor.mjs';
import { includesCommit } from '../reviewed-range.mjs';
import { repository } from './merge-repo.mjs';
import { activateGrant, entriesOf, submitAll } from './queue-lab.mjs';
import { ADA, BEA, queued, twoOwners } from './waiting-aside-lab.mjs';

// These tests write Git settings into HOME and remove them. However they are
// started, that is never the `~/.gitconfig` of whoever started them.
const ownHome = mkdtempSync(join(tmpdir(), 'home-'));
process.env.HOME = ownHome;
process.on('exit', () => rmSync(ownHome, { recursive: true, force: true }));

/** @import { TestContext } from 'node:test' */
/** @import { TestServices } from '#test/types.d.ts' */
/** @import { GitOptions } from '#executor/types.d.ts' */
/** @import { Run } from '#executor/conflict-hunks.mjs' */

/** @param {TestServices} t - Scratch home
 * @param {string} name - Folder below it
 * @returns {GitOptions & {cwd:string}} Git as the leader runs it there */
const at = (t, name) => ({
  cwd: join(t.paths.home, name),
  env: { PATH: process.env.PATH ?? '', HOME: t.paths.home },
});

/** Two questions, one for the type of the object and one for the ancestry.
 * @param {GitOptions} options - Repository
 * @param {string} tip - Where to look from
 * @param {string} candidate - What to look for
 * @returns {Promise<boolean|string>} The answer, or why there is none */
const separately = async (options, tip, candidate) => {
  const input = `${candidate}\n`;
  const check = ['cat-file', '--batch-check=%(objecttype)'];
  const type = await git(check, { ...options, input });
  if (type.trim() === `${candidate} missing`) {
    return false;
  }
  if (type.trim() !== 'commit') {
    return 'Invalid candidate';
  }
  const args = ['merge-base', '--is-ancestor', candidate, tip];
  const { code } = await runGit(args, options);
  return code === 0 || (code === 1 ? false : 'Cannot verify remote ancestry');
};

/** @param {string} remote - Bare repository
 * @param {string} id - Object that is not in a pack
 * @returns {string} Its file */
const fileOf = (remote, id) =>
  join(remote, 'objects', id.slice(0, 2), id.slice(2));

/** Commits next to each other, merged both ways, unrelated and with a wrong
 * clock.
 * @param {TestServices} t - Scratch home
 * @returns {Promise<{options:GitOptions&{cwd:string},ids:Record<string,string>,run:(...args:string[])=>Promise<string>}>} Them by name */
const crossed = async t => {
  const { run, base, head, moved } = await repository(t.paths.home);
  const options = at(t, 'remote.git');
  const tree = await run('rev-parse', `${base}^{tree}`);
  /** @param {string} name - Message
   * @param {string[]} parents - Commits below
   * @param {number} [date] - When, in seconds
   * @returns {Promise<string>} The commit */
  const commit = async (name, parents, date = 1_700_000_100) => {
    const links = parents.flatMap(parent => ['-p', parent]);
    const out = await git(['commit-tree', tree, ...links, '-m', name], {
      ...options,
      env: {
        ...options.env,
        GIT_AUTHOR_NAME: 'Test',
        GIT_AUTHOR_EMAIL: 't@example.org',
        GIT_COMMITTER_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 't@example.org',
        GIT_COMMITTER_DATE: `${date} +0000`,
      },
    });
    return out.trim();
  };
  const one = await commit('one', [head, moved]);
  const other = await commit('other', [moved, head]);
  const past = await commit('past', [one], 1_000_000_000);
  const future = await commit('future', [past], 4_000_000_000);
  const unrelated = await commit('unrelated', []);
  const ids = { base, head, moved, one, other, past, future, unrelated };
  return { options, ids, run };
};

it('finds a commit in a history like a look at its type and its ancestry', async () => {
  await using t = await createTestServices();
  const { options, ids, run } = await crossed(t);
  await run('tag', '-a', 'annotated', '-m', 'tag', ids.head);
  const tag = await run('rev-parse', 'annotated');
  const tree = await run('rev-parse', `${ids.base}^{tree}`);
  const blob = await run('hash-object', '-w', join(options.cwd, 'HEAD'));
  const broken = await run('commit-tree', tree, '-p', ids.head, '-m', 'broken');
  await chmod(fileOf(options.cwd, broken), 0o644);
  await truncate(fileOf(options.cwd, broken), 20);
  const missing = '1'.repeat(40);
  // Half of a history: a commit in the middle is gone.
  const link = ['commit-tree', tree, '-m', 'link', '-p'];
  const hole = await run(...link, ids.head);
  const above = await run(...link, hole);
  const top = await run(...link, above);
  await rm(fileOf(options.cwd, hole));
  const tips = {
    one: ids.one,
    future: ids.future,
    tag,
    tree,
    missing,
    broken,
    above,
    top,
  };
  const candidates = {
    ...ids,
    ...tips,
    blob,
    short: ids.base.slice(0, 12),
    name: 'refs/heads/main',
    capitals: ids.base.toUpperCase(),
    option: '--all',
    nothing: '',
  };
  /** @type {Set<unknown>} */
  const seen = new Set();
  for (const [name, candidate] of Object.entries(candidates)) {
    for (const [on, tip] of Object.entries(tips)) {
      const wanted = await separately(options, tip, candidate).catch(
        () => 'Cannot inspect candidate'
      );
      const found = await includesCommit(options, tip, candidate).catch(
        error => error.message
      );
      assert.equal(found, wanted, `${name} in ${on}`);
      seen.add(found);
    }
  }
  assert.ok(seen.has(true) && seen.has(false));
  assert.ok(seen.has('Invalid candidate'));
  assert.ok(seen.has('Cannot verify remote ancestry'));
});

it('asks again for a commit that came or went', async () => {
  await using t = await createTestServices();
  const { options, ids } = await crossed(t);
  const file = fileOf(options.cwd, ids.head);
  const there = await includesCommit(options, ids.one, ids.head);
  assert.equal(there, true);
  await rename(file, join(t.paths.home, 'away'));
  const gone = await includesCommit(options, ids.one, ids.head);
  assert.equal(gone, false);
  await assert.rejects(includesCommit(options, ids.head, ids.base), {
    message: 'Cannot verify remote ancestry',
  });
  await rename(join(t.paths.home, 'away'), file);
  const back = await includesCommit(options, ids.one, ids.head);
  assert.equal(back, true);
});

it('merges from the start of a review only if both sides know nothing later', async () => {
  await using t = await createTestServices();
  const { options, ids, run } = await crossed(t);
  const env = {
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 't@example.org',
  };
  const commits = [ids.base, ids.head, ids.one, ids.other];
  let starts = 0;
  for (const base of commits) {
    for (const head of commits) {
      const bases = await run('merge-base', '--all', base, head);
      for (const fork of commits) {
        const args = ['--independent', fork, ...bases.split('\n')];
        const list = await run('merge-base', ...args);
        const later = list.split('\n').filter(tip => tip !== fork);
        const shared = await sharedVersion(
          command =>
            git(command, { ...options, env: { ...options.env, ...env } }),
          { base, head, fork }
        );
        const known = list.split('\n').includes(fork);
        if (!later.length) {
          assert.equal(shared, fork);
          starts++;
        } else if (later.length === 1 && !known) {
          assert.equal(shared, later[0]);
        } else {
          assert.ok(!commits.includes(shared), 'joined from several');
        }
      }
    }
  }
  assert.ok(starts > commits.length);
});

it('makes a common version again that Git removed in between', async () => {
  await using t = await createTestServices();
  const { options, ids } = await crossed(t);
  const env = {
    ...options.env,
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 't@example.org',
  };
  const range = { base: ids.one, head: ids.other, fork: ids.base };
  for (const ask of [mergeReviewed, isContained]) {
    /** @type {string|undefined} */
    let made;
    let removed = 0;
    /** What an upkeep does that keeps no loose commits, just after the merge.
     * @type {Run} */
    const run = async (args, input) => {
      if (made && args[0] === 'diff-tree') {
        await rm(fileOf(options.cwd, made));
        made = undefined;
        removed++;
      }
      const out = await git(args, { ...options, env, input });
      if (args.includes('commit-tree') && args.includes('-p') && !removed) {
        made = out.trim();
      }
      return out;
    };
    const wanted = await ask(
      (args, input) => git(args, { ...options, env, input }),
      range
    );
    const found = await ask(run, range);
    assert.equal(found, wanted);
    assert.equal(removed, 1, 'both sides share several versions');
  }
});

it('refuses a target that moved or is not complete', async () => {
  await using t = await createTestServices();
  const { source, run, base, head, moved } = await repository(t.paths.home);
  await run('update-ref', 'refs/heads/main', head);
  const options = at(t, 'whole');
  await mkdir(options.cwd);
  await git(['init', '--bare', '--quiet'], options);
  const tree = await fetchHistory(options, source, 'main', head);
  const expected = await run('rev-parse', `${head}^{tree}`);
  assert.equal(tree, expected);
  await assert.rejects(fetchHistory(options, source, 'main', base), {
    message: 'Base moved during reconciliation',
  });

  await git(['clone', '-q', '--bare', '--depth=1', source, 'part'], {
    ...options,
    cwd: t.paths.home,
  });
  const part = `file://${join(t.paths.home, 'part')}`;
  const cut = at(t, 'cut');
  await mkdir(cut.cwd);
  await git(['init', '--bare', '--quiet'], cut);
  await git(['fetch', '-q', '--depth=1', source, 'refs/heads/main'], cut);
  for (const tip of [head, moved]) {
    // Git tells of a missing part before it says where the branch is.
    await assert.rejects(fetchHistory(cut, part, 'main', tip), {
      message: 'Incomplete history',
    });
  }
});

it('pushes nothing if either branch was elsewhere when it was fetched', async () => {
  await using t = await createTestServices();
  const { source, run, base, head, moved } = await repository(t.paths.home);
  const remote = join(t.paths.home, 'remote.git');
  const bin = join(t.paths.home, 'bin');
  await mkdir(bin);
  const path = process.env.PATH ?? '';
  let asked = 0;
  /** @param {string} name - Folder
   * @param {string} [ref] - Branch that is elsewhere only during the fetch, so
   * a look at the host before or after it notices nothing
   * @returns {ReturnType<typeof fastForward>} What the push did */
  const land = async (name, ref) => {
    const options = at(t, name);
    await mkdir(options.cwd);
    const move = ref ? `git --git-dir='${remote}' update-ref ${ref}` : ':';
    const [away, back] = [moved, ref?.endsWith('main') ? base : head];
    await writeFile(
      join(bin, 'git'),
      `#!/bin/sh
PATH='${path}'
[ "$1" = fetch ] || exec git "$@"
${move} ${away}
git "$@"
code=$?
${move} ${back}
exit $code
`,
      { mode: 0o755 }
    );
    return fastForward(
      { ...options, env: { ...options.env, PATH: `${bin}:${path}` } },
      {
        source,
        base: 'main',
        branch: 'topic',
        head,
        reviewed: head,
        reviewedBase: base,
        verify: false,
        expected: base,
      },
      async () => {
        asked++;
      }
    );
  };
  const target = await land('target', 'refs/heads/main');
  assert.equal(target, null);
  const work = await land('work', 'refs/heads/topic');
  assert.equal(work, null);
  assert.equal(asked, 0);
  const main = await run('rev-parse', 'main');
  assert.equal(main, base);
  const pushed = await land('neither');
  assert.equal(pushed?.confirmed, true);
});

/** Puts a script before Git.
 * @param {TestContext} test - To put the path back
 * @param {TestServices} t - Scratch home
 * @param {string} first - Shell lines that run before Git does */
const before = async (test, t, first) => {
  const bin = join(t.paths.home, 'bin');
  await mkdir(bin);
  const path = String(process.env.PATH);
  const { stdout } = await runCommand('which', ['git']);
  await writeFile(
    join(bin, 'git'),
    `#!/bin/sh\n${first}\nexec '${stdout.trim()}' "$@"\n`,
    { mode: 0o755 }
  );
  process.env.PATH = `${bin}:${path}`;
  test.after(() => {
    process.env.PATH = path;
  });
};

/** Git that notes which commits it fetches by their ids.
 * @param {TestContext} test - To put the path back
 * @param {TestServices} t - Scratch home
 * @param {number} [most] - It is stopped on a fetch of more, as one is that
 * passes its time limit
 * @returns {Promise<() => Promise<{line:string,ids:string[]}[]>>} Those fetches
 * since the last call */
const watched = async (test, t, most = 99) => {
  const log = join(t.paths.home, 'fetched');
  await before(
    test,
    t,
    `case " $* " in *" fetch "*" -- "*)
  count=$(printf '%s\\n' "$@" | grep -cxE '[0-9a-f]{40}')
  [ "$count" = 0 ] || echo "$*" >> '${log}'
  [ "$count" -le ${most} ] || kill -KILL $$;;
esac`
  );
  return async () => {
    const text = await readFile(log, 'utf8').catch(() => '');
    await rm(log, { force: true });
    return text
      .split('\n')
      .filter(Boolean)
      .map(line => ({
        line,
        ids: line.split(' ').filter(word => /^[0-9a-f]{40}$/.test(word)),
      }));
  };
};

/** A host that can break off while it sends. Git reads who packs for it from
 * the settings of its user.
 * @param {TestServices} t - Scratch home, also of the leader
 * @returns {Promise<(mode:'whole'|'away'|'cut'|'commits'|'trees')=>Promise<void>>}
 * What it does from now on. The last three break off a fetch for three or more
 * jobs. `cut` stops while it sends, and notes what the leader kept of it. The
 * others put into the leader's folder what older Git keeps then. To build a job,
 * the leader asks for two commits */
const host = async t => {
  const { home } = t.paths;
  const hook = join(home, 'pack.sh');
  const mode = join(home, 'mode');
  const settings = join(String(process.env.HOME), '.gitconfig');
  await writeFile(
    hook,
    `#!/bin/sh
asked=$(cat)
mode=$(cat '${mode}')
[ "$mode" = away ] && exit 1
wants=$(printf '%s\\n' "$asked" | sed '/^--not$/,$d' | grep -E '^[0-9a-f]{40}$')
if [ "$mode" != whole ] && [ "$(printf '%s\\n' "$wants" | wc -l)" -gt 2 ]; then
  if [ "$mode" = cut ]; then
    printf '%s\\n' "$wants" > '${mode}.sent'
    printf '%s\\n' "$asked" | "$@" | head -c 500
    exit 1
  fi
  for want in $wants; do
    ids=$want
    [ "$mode" = trees ] && ids="$want $(git rev-parse "$want^{tree}")"
    for id in $ids; do
      file=$(printf '%s' "$id" | sed 's|^..|&/|')
      for folder in '${home}'/land-*/objects; do
        mkdir -p "$folder/\${file%/*}"
        cp "objects/$file" "$folder/$file"
      done
    done
    echo "$want" >> '${mode}.sent'
  done
  exit 1
fi
if [ -e '${mode}.sent' ] && [ ! -e '${mode}.kept' ]; then
  : > '${mode}.kept'
  for want in $(cat '${mode}.sent'); do
    ls '${home}'/land-*/objects/"$(printf '%s' "$want" | sed 's|^..|&/|')" >> '${mode}.kept' 2> /dev/null
  done
fi
printf '%s\\n' "$asked" | "$@"
`,
    { mode: 0o755 }
  );
  await writeFile(mode, 'whole');
  await writeFile(settings, `[uploadpack]\n\tpackObjectsHook = ${hook}\n`);
  return value => writeFile(mode, value);
};

/** @param {TestServices} t - Scratch home
 * @returns {Promise<string[]>} Commits whose shared fetch broke off */
const brokenOff = async t => {
  const sent = await readFile(join(t.paths.home, 'mode.sent'), 'utf8');
  return sent.trim().split('\n');
};

it('goes on with a job in line after a shared fetch broke off half-way', async test => {
  await using t = await createTestServices();
  const answers = await host(t);
  test.after(() => rm(join(String(process.env.HOME), '.gitconfig')));
  const fetched = await watched(test, t);
  const repo = await queued(t, ['rounds']);
  const first = await repo.entry('rounds');
  // Queued while the host is away, so nobody has compared its two rounds yet.
  await answers('away');
  await repo.work('switch', '-qC', 'second', first.head);
  await repo.commit('second round', { later: 'later\n' });
  const second = await repo.submit(first.head, repo.ids.rounds);
  await repo.review(second);
  repo.ids.second = second.id;
  const others = await submitAll(repo, ['two', 'three']);
  Object.assign(repo.ids, others);
  const waiting = await repo.entry('second');
  assert.ok(waiting.unverified);

  await answers('commits');
  await fetched();
  const tip = await repo.run('rev-parse', 'refs/heads/main');
  await processProject(repo.ctx, repo.p);
  const sent = await brokenOff(t);
  assert.ok(sent.includes(second.head), 'its commit came without files');
  const asked = await fetched();
  const alone = asked.filter(({ ids }) => ids.length === 1);
  assert.ok(alone.some(({ ids }) => ids[0] === second.head));
  for (const { line } of alone) {
    assert.ok(line.includes(`--negotiation-tip=${tip}`), line);
  }
  const read = await repo.entry('second');
  assert.equal(read.unverified, undefined);
  assert.notEqual(read.state, 'failed', read.reason);
  await repo.asked('second');
});

/** @param {Record<number,string>} edits - New lines by position
 * @returns {string} A file that Git has to read to merge it */
const text = edits =>
  Array.from({ length: 30 }, (_, i) => `${edits[i] ?? i}\n`).join('');

for (const mode of /** @type {const} */ (['commits', 'trees'])) {
  it(`sees work on the target after a shared fetch broke off half-way (${mode})`, async test => {
    await using t = await createTestServices();
    const answers = await host(t);
    test.after(() => rm(join(String(process.env.HOME), '.gitconfig')));
    const names = ['one', 'two', 'three'];
    const files = { one: { shared: text({ 2: 'mine' }) } };
    const seed = { shared: text({}) };
    const repo = await queued(t, names, {}, { files, seed });
    // A person puts it on the target together with an edit of their own.
    await repo.work('fetch', '-q', 'origin');
    await repo.work('switch', '-qC', 'squash', 'origin/main');
    await repo.commit('squash', {
      one: 'one\n',
      shared: text({ 2: 'mine', 25: 'theirs' }),
    });
    await repo.publish('HEAD');
    const { head, sourceBranch } = await repo.entry('one');
    await repo.run('update-ref', '-d', `refs/heads/${sourceBranch}`);

    await answers(mode);
    await processProject(repo.ctx, repo.p);
    const sent = await brokenOff(t);
    assert.ok(sent.includes(head), 'its commit came without files');
    const entry = await repo.entry('one');
    assert.equal(entry.state, 'landed-equivalent', entry.reason);
    const started = await repo.jobsFor('one');
    assert.deepEqual(started, []);
  });
}

it('keeps nothing of a shared fetch that broke off', async test => {
  await using t = await createTestServices();
  const answers = await host(t);
  test.after(() => rm(join(String(process.env.HOME), '.gitconfig')));
  const repo = await queued(t, ['one', 'two', 'three']);
  const tip = await repo.move('first');
  await answers('cut');
  await processProject(repo.ctx, repo.p);
  const sent = await brokenOff(t);
  assert.equal(sent.length, 3);
  // Newer Git keeps none of it anyway.
  const kept = await readFile(join(t.paths.home, 'mode.kept'), 'utf8');
  assert.equal(kept, '');
  const entries = await entriesOf(repo);
  for (const { inspected } of entries.values()) {
    assert.equal(inspected, tip);
  }

  // Unlike a Git that was stopped, this says nothing about their size.
  await rm(join(t.paths.home, 'mode.sent'));
  await repo.move('second');
  await processProject(repo.ctx, repo.p);
  const again = await brokenOff(t);
  assert.equal(again.length, 3);
});

it('does not ask again for commits together that Git was stopped on', async test => {
  await using t = await createTestServices();
  // Two commits come together in time, three do not.
  const fetched = await watched(test, t, 2);
  const repo = await queued(t, ['one', 'two', 'three']);
  /** @returns {Promise<string[][]>} What one pass asked for together */
  const together = async () => {
    await fetched();
    await processProject(repo.ctx, repo.p);
    const asked = await fetched();
    // To build a job, the leader fetches its commit along with the target.
    return asked
      .filter(({ line }) => line.includes('fetch.unpackLimit'))
      .map(({ ids }) => ids);
  };
  await repo.move('first');
  const stopped = await together();
  assert.deepEqual(
    stopped.map(ids => ids.length),
    [3]
  );

  const tip = await repo.move('second');
  const next = await together();
  assert.deepEqual(next, []);
  const entries = await entriesOf(repo);
  for (const { inspected } of entries.values()) {
    assert.equal(inspected, tip);
  }

  // The lab finishes the oldest queued job, so none may be left.
  await repo.serve();
  const added = await submitAll(repo, ['four', 'five']);
  Object.assign(repo.ids, added);
  await repo.move('third');
  const later = await together();
  const four = await repo.entry('four');
  const five = await repo.entry('five');
  assert.deepEqual(
    later.map(ids => ids.toSorted()),
    [[four.head, five.head].toSorted()],
    'the others are still asked for together'
  );
});

it('compares the other jobs although the host lost the commit of one', async () => {
  await using t = await createTestServices();
  const repo = await queued(t, ['one', 'two', 'three']);
  const { run, ids, work } = repo;
  const { head } = await repo.entry('two');
  const file = fileOf(join(t.paths.home, 'remote.git'), head);
  const away = join(t.paths.home, 'away');
  await repo.move('first');
  await rename(file, away);
  const packed = await gitTry(['cat-file', '-e', head], at(t, 'remote.git'));
  assert.equal(packed, null, 'the host cannot send it');
  /** @returns {Promise<Record<string,string|undefined>>} What each was compared with */
  const pass = async () => {
    await processProject(repo.ctx, repo.p);
    const entries = await entriesOf(repo);
    return Object.fromEntries(
      Object.entries(ids).map(([name, id]) => [
        name,
        entries.get(id)?.inspected,
      ])
    );
  };
  const tip = await run('rev-parse', 'main');
  const without = await pass();
  assert.equal(without.one, tip);
  assert.equal(without.three, tip);
  assert.notEqual(without.two, tip);
  await rename(away, file);
  const all = await pass();
  assert.deepEqual(all, { one: tip, two: tip, three: tip });

  // The content of one arrives, and that of another arrives and goes again.
  await work('fetch', '-q', 'origin');
  await work('switch', '-qC', 'moved', 'origin/main');
  await repo.commit('copies', { one: 'one\n', three: 'three\n' });
  await work('rm', '-q', 'three');
  await repo.commit('takes one back', {});
  await repo.publish('HEAD');
  await pass();
  const entries = await entriesOf(repo);
  assert.equal(entries.get(ids.one)?.state, 'landed-equivalent');
  assert.notEqual(entries.get(ids.three)?.state, 'landed-equivalent');
  assert.notEqual(entries.get(ids.two)?.state, 'landed-equivalent');
});

it('builds approved work again if the target moves in the middle of a pass', async () => {
  await using t = await createTestServices();
  await twoOwners(t);
  const repo = await queued(t, ['one'], { approvalMode: 'standing' });
  await activateGrant(repo, ADA);
  let passed = false;
  let moves = 0;
  repo.hooks.required = async () => {
    if (passed && !moves++) {
      // The pass has already read the branches, and now waits for the host.
      await repo.move('meanwhile');
    }
    return passed;
  };
  await repo.asked('one');
  await repo.passes(2);
  const { candidate } = await repo.entry();
  passed = true;
  await repo.approve('one', BEA);
  await processProject(repo.ctx, repo.p);
  assert.ok(moves, 'the target moved during this pass');
  const entry = await repo.entry();
  assert.equal(entry.state, 'waiting');
  assert.match(String(entry.reason), /run again on the target/);
  await repo.lands('one');
  const done = await repo.entry();
  assert.notEqual(done.candidate, candidate);
});

/** Work that a person put on the target with an edit of their own, before they
 * deleted its branch. Git dies whenever it compares it.
 * @param {TestContext} test - To put the path back
 * @param {TestServices} t - Scratch home
 * @returns {Promise<{repo:Awaited<ReturnType<typeof queued>>,dying:string}>} The
 * queue, and the file that makes Git die */
const compared = async (test, t) => {
  const dying = join(t.paths.home, 'dying');
  await before(
    test,
    t,
    `case " $* " in *" merge-tree "*) [ ! -e '${dying}' ] || kill -KILL $$;; esac`
  );
  const files = { one: { shared: text({ 2: 'mine' }) } };
  const seed = { shared: text({}) };
  const repo = await queued(t, ['one'], {}, { files, seed });
  await repo.work('fetch', '-q', 'origin');
  await repo.work('switch', '-qC', 'squash', 'origin/main');
  const shared = text({ 2: 'mine', 25: 'theirs' });
  await repo.commit('squash', { one: 'one\n', shared });
  await repo.publish('HEAD');
  const { sourceBranch } = await repo.entry('one');
  await repo.run('update-ref', '-d', `refs/heads/${sourceBranch}`);

  await writeFile(dying, '');
  return { repo, dying };
};

it('looks again at work on the target when Git was killed while it compared', async test => {
  await using t = await createTestServices();
  const { repo, dying } = await compared(test, t);
  await processProject(repo.ctx, repo.p);
  const undecided = await repo.entry('one');
  assert.notEqual(undecided.state, 'retired', undecided.reason);

  await rm(dying);
  await processProject(repo.ctx, repo.p);
  const entry = await repo.entry('one');
  assert.equal(entry.state, 'landed-equivalent', entry.reason);
});

it('gives up on a comparison that Git never finishes', async test => {
  await using t = await createTestServices();
  const { repo } = await compared(test, t);
  const tip = await repo.run('rev-parse', 'refs/heads/main');
  // However fast the passes come, a minute counts once.
  for (let pass = 0; pass < 4; pass++) {
    await processProject(repo.ctx, repo.p);
  }
  let entry = await repo.entry('one');
  assert.equal(entry.stopped?.times, 1);
  assert.notEqual(entry.inspected, tip);
  for (let minute = 0; minute < 6 && entry.inspected !== tip; minute++) {
    t.clock.advance(MINUTE_MS);
    // A pass whose landing fails as well keeps nothing of what it compared.
    await processProject(repo.ctx, repo.p);
    await processProject(repo.ctx, repo.p);
    entry = await repo.entry('one');
  }
  assert.equal(entry.stopped?.times, 3);
  assert.equal(entry.inspected, tip);
});
