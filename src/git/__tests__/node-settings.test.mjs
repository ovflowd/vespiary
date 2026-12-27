/** @import { Project, Job, TokenRole } from '#services/models.d.ts' */
/** @import { ModuleContext } from '../../types.d.ts' */
/** @import { Entry } from '../queue/types.d.ts' */
/** @import { QueueHooks } from '../queue/__tests__/types.d.ts' */
/** @import { QueueService, JobsService } from '#services/types.d.ts' */

import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { sandboxProblem } from '#test/git-jail.mjs';
import { createTestServices } from '#test/services.mjs';

import { parseCommit } from '../commit-payload.mjs';
import { cluster, SATELLITE } from './lending-lab.mjs';
import { daemon } from './node-lab.mjs';

/** @import { TestContext } from 'node:test' */
/** @import {TestServices} from '#test/types.d.ts' */

const DRIVER = {
  '.gitconfig':
    '[core]\n\tattributesfile = $HOME/global-attributes\n[merge "theirs"]\n\tdriver = cp %B %A\n',
  'global-attributes': '*.txt merge=theirs\n',
};

/** Git settings of a daemon's user, each of which made another commit of the
 * same change before the executor fixed them for a candidate. */
const BUILDER = {
  '.gitconfig': [
    '[author]\n\tname = Somebody\n\temail = somebody@example.net',
    '[committer]\n\tname = Somebody\n\temail = somebody@example.net',
    '[i18n]\n\tcommitEncoding = ISO-8859-1',
    '[commit]\n\tcleanup = verbatim',
    '[core]\n\thooksPath = $HOME/hooks\n\tautocrlf = true',
    '[merge]\n\trenormalize = true',
    '[log]\n\tshowSignature = true\n',
  ].join('\n'),
  'hooks/commit-msg': '#!/bin/sh\necho "Hooked: yes" >>"$1"\n',
  'hooks/pre-commit': '#!/bin/sh\necho hooked >hooked && git add hooked\n',
};

/** The same for the node that plans the candidate and checks it. Its merges
 * touch no checkout, so they also leave out the attributes file of the user. */
const PLANNER = {
  ...DRIVER,
  '.gitconfig': `${DRIVER['.gitconfig']}[merge]\n\trenormalize = true\n[log]\n\tshowSignature = true\n`,
};

/** A primary and a satellite whose daemons run as users with Git settings of
 * their own.
 * @param {TestServices} t - Scratch home of the primary
 * @param {TestContext} test - Closes what it opens
 * @param {{mergeMethod:string,conflicts?:boolean,isolated?:boolean,files:Record<string,Record<string,string>>}} setup - Queue settings, whether jobs have a user of their own, and the files in each daemon user's home
 * @returns {Promise<{ repo: { t: TestServices; p: Project; ctx: ModuleContext; run: (...args: string[]) => Promise<string>; work: (...args: string[]) => Promise<string>; commit: (name: string, files: Record<string, string>) => Promise<string>; submit: (baseCommit: string, parentId?: string) => Promise<{ id: string; head: string; }>; review: ({ id, head }: { id: string; head: string; }, verdict?: string) => Promise<void>; publish: (name: string) => Promise<string>; drain: (id: string, replies?: { answers?: string[][]; verdict?: string; authorize?: () => Promise<void>; }) => Promise<{ entry: Entry; reviews: number; }>; serve: (reply?: (job: Job) => Promise<string | undefined>, hold?: (job: Job) => boolean) => Promise<void>; release: () => Promise<void>; hooks: QueueHooks; queue: QueueService; source: string; root: string; history: () => Promise<string>; jobs: JobsService; }; seen: { job?: Job & { leaseToken: string; }; refused: string[]; built: string[][]; old?: boolean; lost?: boolean; }; own: [string, string][]; lentRows: () => Promise<Record<string, any>[]>; socket: string; access: { id: string; token: string; role: TokenRole; label: string; expiresAt: number | null; }; }>}
 */
async function users(t, test, { files, isolated, ...policy }) {
  const made = await cluster(t, test, policy);
  const { repo } = made;
  const satellite = await daemon(repo, test, {
    name: SATELLITE,
    files: files.satellite,
    isolated,
  });
  const primary = await daemon(repo, test, {
    name: 'primary',
    files: files.primary,
    isolated,
  });
  if (isolated) {
    // Landing scratch belongs to the primary, outside the remote repository.
    repo.ctx.paths = primary.paths;
  }
  const built = { [SATELLITE]: satellite, [t.nodeId]: primary };
  // Git needs writable temporary files to verify SSH signatures.
  repo.ctx.env = {
    PATH: process.env.PATH,
    HOME: primary.user,
    TMPDIR: primary.user,
  };
  repo.hooks.build = (job, signing) =>
    built[String(job.leaseNode)].build(job, signing);
  return made;
}

/** Such nodes, and a reviewed change of two commits that the target moved
 * under.
 * @param {TestServices} t - Scratch home of the primary
 * @param {TestContext} test - Closes what it opens
 * @param {Parameters<typeof users>[2]} setup - Queue settings and the files in each daemon user's home
 * @returns {Promise<{ item: { id: string; head: string; }; repo: { t: TestServices; p: Project; ctx: ModuleContext; run: (...args: string[]) => Promise<string>; work: (...args: string[]) => Promise<string>; commit: (name: string, files: Record<string, string>) => Promise<string>; submit: (baseCommit: string, parentId?: string) => Promise<{ id: string; head: string; }>; review: ({ id, head }: { id: string; head: string; }, verdict?: string) => Promise<void>; publish: (name: string) => Promise<string>; drain: (id: string, replies?: { answers?: string[][]; verdict?: string; authorize?: () => Promise<void>; }) => Promise<{ entry: Entry; reviews: number; }>; serve: (reply?: (job: Job) => Promise<string | undefined>, hold?: (job: Job) => boolean) => Promise<void>; release: () => Promise<void>; hooks: QueueHooks; queue: QueueService; source: string; root: string; history: () => Promise<string>; jobs: JobsService; }; seen: { job?: Job & { leaseToken: string; }; refused: string[]; built: string[][]; old?: boolean; lost?: boolean; }; own: [string, string][]; lentRows: () => Promise<Record<string, any>[]>; socket: string; access: { id: string; token: string; role: TokenRole; label: string; expiresAt: number | null; }; }>}
 */
async function nodes(t, test, setup) {
  const made = await users(t, test, setup);
  const { repo, own } = made;
  const { commit, work, publish, submit, review, root } = repo;
  const start = await commit('start', {
    'crlf.txt': 'a\r\nb\r\nc\r\n',
    'lf.txt': 'a\nb\nc\nd\ne\nf\ng\n',
  });
  await publish('HEAD');
  await work('switch', '-qC', 'change', start);
  // A merge lands the reviewed commits themselves, so they are signed.
  for (const [key, value] of own) {
    await work('config', key, value);
  }
  await commit('first: naïve\n\nWhy it is needed.', {
    'crlf.txt': 'a\r\nb\r\nc\r\nwork\r\n',
    'lf.txt': 'work\na\nb\nc\nd\ne\nf\ng\n',
  });
  await writeFile(join(root, 'new.txt'), 'new\r\nfile\r\n');
  await work('add', '-A');
  const untidy = 'second  \n\n\nspaces at the end   \n#1 is no comment\n\n\n';
  await work('commit', '-q', '--cleanup=verbatim', '-m', untidy);
  const item = await submit(start);
  for (const [key] of own) {
    await work('config', '--unset', key);
  }
  await work('switch', '-qC', 'target', start);
  await commit('target', {
    'crlf.txt': 'target\r\na\r\nb\r\nc\r\n',
    'lf.txt': 'a\nb\nc\nd\ne\nf\ng\ntarget\n',
  });
  await publish('HEAD');
  await review(item);
  return { ...made, item };
}

describe('a candidate on nodes whose users have Git settings of their own', () => {
  const methods = ['squash', 'keep', 'rebase'];
  const ways = methods.flatMap(mergeMethod => [
    { mergeMethod, conflicts: false, isolated: false },
    { mergeMethod, conflicts: true, isolated: false },
    { mergeMethod, conflicts: false, isolated: true },
  ]);
  for (const { mergeMethod, conflicts, isolated } of ways) {
    const how = `${mergeMethod}, repair ${conflicts ? 'on' : 'off'}${isolated ? ', with an agent user' : ''}`;
    it(`is the commit the queue prepared, byte for byte (${how})`, async test => {
      await using t = await createTestServices();
      if (isolated) {
        // An isolated checkout needs a bind mount for its private worktree list.
        const missing = await sandboxProblem(t.paths);
        if (missing) {
          test.skip(missing);
          return;
        }
      }
      const files = { satellite: BUILDER, primary: PLANNER };
      const { repo, seen, lentRows, item } = await nodes(t, test, {
        mergeMethod,
        conflicts,
        isolated,
        files,
      });
      const { entry } = await repo.drain(item.id);
      assert.equal(entry.state, 'landed', entry.reason);
      assert.deepEqual(seen.refused, []);
      assert.deepEqual(seen.built, [['Integrate', SATELLITE]]);
      const rows = await lentRows();
      assert.equal(rows.length, mergeMethod === 'rebase' ? 2 : 1);
      const log = await repo.run('log', '-1', '--format=%cn <%ce>%n%B', 'main');
      assert.match(log, /^Author <author@example\.org>\n/);
      assert.doesNotMatch(log, /Hooked/);
      const built = await repo.jobs.get(String(entry.integration));
      assert.doesNotMatch(String(built.metadata.subjectBody), /signature/i);
      const landed = await repo.run('ls-tree', '--name-only', 'main');
      assert.deepEqual(landed.split('\n'), ['crlf.txt', 'lf.txt', 'new.txt']);
    });
  }

  // Git has no setting that leaves a merge driver of the user out of a merge
  // in a checkout, which a rebase needs.
  for (const idle of ['', 'drained', 'at job limit 0']) {
    it(`is built again on the node with the key${idle && `, also ${idle},`} after a merge driver on the other node made another one, and its entry says why`, async test => {
      await using t = await createTestServices();
      const files = { satellite: DRIVER, primary: {} };
      const { repo, seen, item } = await nodes(t, test, {
        mergeMethod: 'rebase',
        files,
      });
      const { queue, nodes: registry } = t.services;
      if (idle === 'drained') {
        await registry.setDraining(t.nodeId, true, { by: 'test' });
      } else if (idle) {
        const lease = queue.lease.bind(queue);
        queue.lease = request =>
          lease(
            request.nodeId === t.nodeId ? { ...request, capacity: 0 } : request
          );
      }
      const { entry } = await repo.drain(item.id);
      assert.equal(entry.state, 'landed', entry.reason);
      const told =
        /the tree of this commit is not what the merge queue prepared for job \S+\. .*a merge driver.* in the Git settings of the daemon's user there/;
      assert.equal(seen.refused.length, 1);
      assert.match(seen.refused[0], told);
      assert.deepEqual(seen.built, [
        ['Integrate', SATELLITE],
        ['Integrate', t.nodeId],
      ]);
      const [line] = entry.history ?? [];
      assert.match(line, /^Another node got no signature for this candidate/);
      assert.match(line, told);
    });
  }
});

describe('a new file in a directory that the target renamed', () => {
  // Git by default calls it a conflict. With `false` it leaves the file where
  // the work put it, which is the reviewed change and would land.
  const NO_FOLLOW = { '.gitconfig': '[merge]\n\tdirectoryRenames = false\n' };
  const ways = ['squash', 'keep', 'rebase'].flatMap(mergeMethod => [
    { mergeMethod, conflicts: false },
    { mergeMethod, conflicts: true },
  ]);
  for (const { mergeMethod, conflicts } of ways) {
    const how = `${mergeMethod}, repair ${conflicts ? 'on' : 'off'}`;
    it(`is a conflict on every node, whatever merge.directoryRenames its user has (${how})`, async test => {
      await using t = await createTestServices();
      const files = { satellite: {}, primary: NO_FOLLOW };
      const setup = { mergeMethod, conflicts, files };
      const { repo, seen } = await users(t, test, setup);
      const { commit, work, publish, submit, review, root } = repo;
      await mkdir(join(root, 'old'));
      const start = await commit('start', { 'old/a': 'a\n', 'old/b': 'b\n' });
      await publish('HEAD');
      await work('switch', '-qC', 'change', start);
      await commit('work', { 'old/new': 'new\n' });
      const item = await submit(start);
      await work('switch', '-qC', 'target', start);
      await work('mv', 'old', 'renamed');
      await commit('target', {});
      await publish('HEAD');
      await review(item);
      const { entry } = await repo.drain(item.id);
      assert.equal(entry.state, 'failed');
      const told = conflicts
        ? /^Unsupported deletion or mode conflict$/
        : /conflict with target in renamed\/new/;
      assert.match(String(entry.reason), told);
      // The queue planned no commit for it, so no other node got the job.
      assert.deepEqual(seen.built, [['Integrate', t.nodeId]]);
      assert.deepEqual(seen.refused, []);
    });
  }
});

describe('a line that both sides changed', () => {
  // With `union` Git keeps both lines and reports no conflict.
  const UNION = { '.gitconfig': '[merge]\n\tdefault = union\n' };
  for (const mergeMethod of ['squash', 'keep', 'rebase']) {
    it(`stays a conflict, whatever merge.default the users have (${mergeMethod})`, async test => {
      await using t = await createTestServices();
      const files = { satellite: UNION, primary: UNION };
      const setup = { mergeMethod, conflicts: false, files };
      const { repo } = await users(t, test, setup);
      const { commit, work, publish, submit, review } = repo;
      const start = await commit('start', { line: 'start\n' });
      await publish('HEAD');
      await work('switch', '-qC', 'change', start);
      await commit('work', { line: 'work\n' });
      const item = await submit(start);
      await work('switch', '-qC', 'target', start);
      await commit('target', { line: 'target\n' });
      await publish('HEAD');
      await review(item);
      const { entry } = await repo.drain(item.id);
      assert.equal(entry.state, 'failed');
      assert.match(String(entry.reason), /conflict with target in line/);
    });
  }
});

it('names the header of a commit that it does not sign', () => {
  const who = 'A <a@example.org> 1700000000 +0000';
  const commit = `tree ${'a'.repeat(40)}\nauthor ${who}\ncommitter ${who}\nencoding ISO-8859-1\n\nx\n`;
  assert.throws(
    () => parseCommit(Buffer.from(commit)),
    /not one plain commit: it has the header encoding$/
  );
});
