import assert from 'node:assert/strict';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { it } from 'node:test';

import { VespiaryError } from '#core/errors.mjs';
import { jobBranchOwner } from '#git/branches/ownership.mjs';
import { assertNames } from '#git/commit-names.mjs';
import { assertCandidate } from '#git/queue/reviewed-range.mjs';
import { scrubText } from '#services/logs/redaction.mjs';
import {
  cleanupExecutors,
  createExecutorHarness,
  waitForState,
  createSourceRepo,
  git,
} from '#test/executor.mjs';
import { createTestServices } from '#test/services.mjs';

import { git as run, gitEnvironmentFrom } from '../git.mjs';
import {
  publish,
  publishFinalCommit,
  repositoryIdentity,
  publishRound,
} from '../publish.mjs';
import { pushJob } from '../push-job.mjs';

/** @import {TestContext} from 'node:test' */
/**
 * @param {TestContext} t - Cleanup scope
 * @returns {Promise<string>} Local repository
 */
const repo = async t => {
  const cwd = await createSourceRepo();
  t.after(() => rm(cwd, { recursive: true, force: true }));
  return cwd;
};

/**
 * Returns publication input and its remote.
 * @param {TestContext} t - Cleanup scope
 * @returns {Promise<{ remote: string; input: { id: string; branch: string; project: { sourceKind: 'git'; source: string; defaultBranch: string; }; options: { cwd: string; env: Record<string, string>; }; env: Record<string, string>; identity: string; commit: string; }; }>}
 */
const fixture = async t => {
  const remote = await repo(t);
  const cwd = await repo(t);
  // The job must have its own tip even when both fixtures start in the same second.
  git(cwd, ['commit', '--allow-empty', '-m', 'job work']);
  const source = `file://${remote}`;
  git(cwd, ['remote', 'add', 'origin', source]);
  git(cwd, ['remote', 'set-url', '--push', 'origin', source]);
  const project = {
    sourceKind: /** @type {const} */ ('git'),
    source,
    defaultBranch: 'main',
  };
  const env = gitEnvironmentFrom(process.env);
  const options = { cwd, env };
  const identity = await repositoryIdentity(project, options);
  assert.ok(identity);
  const id = 'j_0123456789012345678901';
  return {
    remote,
    input: {
      id,
      branch: `vespiary/${id}`,
      project,
      options,
      env,
      identity,
      commit: git(cwd, ['rev-parse', 'HEAD']),
    },
  };
};

it('refuses a literal push URL rewritten despite an explicit origin pushurl', async t => {
  const { remote, input } = await fixture(t);
  const other = await repo(t);
  git(input.options.cwd, [
    'config',
    `url.file://${other}.pushInsteadOf`,
    input.project.source,
  ]);
  await assert.rejects(publish(input), /repository/);
  for (const path of [remote, other]) {
    assert.equal(git(path, ['branch', '--list', input.branch]), '');
  }
});

it('scrubs Git token headers from saved diagnostics', () => {
  for (const header of [
    'PRIVATE-TOKEN',
    'JOB-TOKEN',
    'X-Auth-Token',
    'X-API-Key',
  ]) {
    assert.doesNotMatch(scrubText(`remote: ${header}: leaked`), /leaked/);
  }
});

it('publishes recorded fix branches and retries identical and descendant commits', async t => {
  const { remote, input } = await fixture(t);
  const branch = `${input.branch}-r1`;
  const fix = {
    ...input,
    id: 'j_1123456789012345678901',
    branch,
    recordedBranch: branch,
  };
  await assert.rejects(
    publish({ ...fix, recordedBranch: input.branch }),
    /non-job/
  );
  await publish(fix);
  await publish(input);
  await publish(input);
  const { cwd } = input.options;
  git(cwd, ['commit', '--allow-empty', '-m', 'next']);
  const commit = git(cwd, ['rev-parse', 'HEAD']);
  await publish({ ...input, commit });
  assert.equal(git(remote, ['rev-parse', input.branch]), commit);
  await assert.rejects(publish(input), /fast-forward/);
});

it('repeats a push after a network error that quotes the server', async t => {
  const { remote, input } = await fixture(t);
  let pushes = 0;
  const context = {
    /** @type {typeof run} */
    run: async (args, options) => {
      if (args.includes('push')) {
        pushes += 1;
        if (pushes === 1) {
          throw new VespiaryError(
            'E_INTERNAL',
            'git transport failed: network error: Internal Server Error'
          );
        }
      }
      return run(args, options);
    },
  };
  await publishFinalCommit({ ...input, context }, true);
  assert.equal(pushes, 2);
  assert.equal(git(remote, ['rev-parse', input.branch]), input.commit);
});

it('publishes only matching recorded custom names under current protections', async t => {
  const { input, remote } = await fixture(t);
  const branch = 'feat/ui-tabs';
  const project = { ...input.project, jobBranchPatterns: ['feat/ui-*'] };
  const named = {
    ...input,
    project,
    branch,
    recordedBranch: branch,
    branchRules: [],
  };
  for (const change of [
    { project: input.project },
    { project: { ...project, jobBranchPatterns: [] } },
    { project: { ...project, defaultBranch: null } },
    { project: { ...project, defaultBranch: branch } },
    { recordedBranch: 'feat/ui-other' },
    { branchRules: undefined },
    { project: { ...project, jobBranchPatterns: ['feat/UI-*'] } },
    { project: { ...project, jobBranchPatterns: ['feat/ui'] } },
    { project: { ...project, jobBranchPatterns: ['feat/*', '*'] } },
  ]) {
    await assert.rejects(publish({ ...named, ...change }), /non-job/);
  }
  await assert.rejects(
    publish({ ...named, branchRules: ['FEAT/*'] }),
    /protected/
  );
  for (const name of [
    'main',
    'MASTER',
    'release/v1',
    'vespiary/another',
    'vespiary-other',
    'origin/topic',
    'refs/heads/topic',
  ]) {
    await assert.rejects(
      publish({
        ...named,
        branch: name,
        recordedBranch: name,
        project: { ...project, jobBranchPatterns: [`${name[0]}*`] },
      }),
      /protected|non-job/
    );
  }
  git(remote, ['branch', branch]);
  await assert.rejects(publish(named), /shares a protected/);
  git(remote, ['symbolic-ref', 'HEAD', `refs/heads/${branch}`]);
  await assert.rejects(publish(named), /default remote/);
});

it('requires a receipt for the job, project, repository, branch and exact previous tip', async t => {
  await using test = await createTestServices();
  const { input, remote } = await fixture(t);
  const { kv } = test.services;
  const branch = 'feat/ui-tabs';
  const project = { ...input.project, jobBranchPatterns: [branch, 'fix/*'] };
  const owner = jobBranchOwner(kv, 'demo', input.id);
  const named = {
    ...input,
    project,
    branch,
    recordedBranch: branch,
    branchRules: [],
    owner,
  };
  const created = await publish(named);
  assert.equal(created, true);
  const retried = await publish(named);
  assert.equal(retried, false);
  for (const other of [
    undefined,
    jobBranchOwner(kv, 'demo', 'other'),
    jobBranchOwner(kv, 'other', input.id),
  ]) {
    await assert.rejects(publish({ ...named, owner: other }), /own/);
  }
  const otherRepo = jobBranchOwner(kv, 'demo', input.id);
  await assert.rejects(
    otherRepo('different repository', branch, input.commit),
    /own/
  );
  const { cwd } = input.options;
  git(cwd, ['commit', '--allow-empty', '-m', 'second']);
  const commit = git(cwd, ['rev-parse', 'HEAD']);
  git(remote, ['branch', 'fix/other', branch]);
  await assert.rejects(
    publish({
      ...named,
      branch: 'fix/other',
      recordedBranch: 'fix/other',
      commit,
    }),
    /own/
  );
  await publish({ ...named, commit });
  assert.equal(git(remote, ['rev-parse', branch]), commit);
  await assert.rejects(publish(named), /fast-forward/);
  git(remote, ['branch', '-f', branch, input.commit]);
  await assert.rejects(publish({ ...named, commit }), /own/);
  git(remote, ['branch', '-f', branch, commit]);
  await assert.rejects(publish({ ...named, commit }), /own/);
});

it('does not adopt a custom branch created between discovery and receive-pack', async t => {
  await using test = await createTestServices();
  const { input, remote } = await fixture(t);
  const branch = 'feat/race';
  const named = {
    ...input,
    project: { ...input.project, jobBranchPatterns: ['feat/*'] },
    branch,
    recordedBranch: branch,
    branchRules: [],
    owner: jobBranchOwner(test.services.kv, 'demo', input.id),
  };
  await publish(input);
  const context = {
    /** @type {typeof run} */
    run: async (args, options) => {
      if (args.includes('push')) {
        git(remote, ['branch', branch, input.commit]);
      }
      return run(args, options);
    },
  };
  await assert.rejects(publish({ ...named, context }), /refused|failed/);
  await assert.rejects(publish(named), /own/);
});

it("sends a fix of another job's custom branch to a branch of its own", async t => {
  await using test = await createTestServices();
  const { input, remote } = await fixture(t);
  const { kv } = test.services;
  const branch = 'feat/ui-tabs';
  const named = {
    ...input,
    project: { ...input.project, jobBranchPatterns: ['feat/*'] },
    branch,
    recordedBranch: branch,
    branchRules: [],
    owner: jobBranchOwner(kv, 'demo', input.id),
  };
  await publish(named);
  const { cwd } = input.options;
  git(cwd, ['commit', '--allow-empty', '-m', 'fix']);
  const commit = git(cwd, ['rev-parse', 'HEAD']);
  const fixId = `j_${'b'.repeat(22)}`;
  const published = await publishRound(
    { ...named, commit, owner: jobBranchOwner(kv, 'demo', fixId) },
    fixId
  );
  assert.equal(published.branch, `vespiary/${fixId}-r1`);
  assert.equal(git(remote, ['rev-parse', published.branch]), commit);
  assert.equal(git(remote, ['rev-parse', branch]), input.commit);
});

/** @import {Services} from '#services/types.d.ts' */
/** Connect a person with multiple confirmed addresses.
 * @param {Services} services - Test store
 * @param {string} [name] - Somebody else with the same addresses
 * @returns {Promise<string>} Their id */
async function connectAlice(services, name = 'Alice') {
  const { id } = await services.people.create({
    name,
    roles: ['owner'],
  });
  const mine = services.git.of(id);
  const account = await mine.createAccount({
    label: 'work',
    host: 'github.com',
    hostType: 'github',
    method: 'token',
    secret: 'fake-login',
  });
  await mine.recordAccountCheck(account.id, {
    check: { status: 'ok', at: 1, detail: 'ok' },
    emails: [
      'alice@example.org',
      'other@example.org',
      '34+alice@users.noreply.github.com',
    ],
  });
  return id;
}

for (const [role, email] of [
  ['author', 'OTHER@EXAMPLE.ORG'],
  ['committer', '34+someone+else@users.noreply.github.com'],
  ['Co-authored-by', 'ALICE@users.noreply.github.com'],
  ['Signed-off-by', 'Alice@example.org'],
]) {
  it(`blocks a connected ${role} even below a follow-up`, async t => {
    await using db = await createTestServices();
    const { services } = db;
    const alice = await connectAlice(services);
    const bob = await services.people.create({
      name: 'Bob',
      roles: ['member'],
    });
    const { remote, input } = await fixture(t);
    const { cwd } = input.options;
    const name = `Somebody <${email}>`;
    git(cwd, [
      '-c',
      `user.email=${role === 'committer' ? email : 'bob@example.org'}`,
      'commit',
      '--allow-empty',
      '--author',
      role === 'author' ? name : 'Bob <bob@example.org>',
      '-m',
      'work',
      '-m',
      role.includes('-') ? `${role.toUpperCase()}: ${name}` : 'body',
    ]);
    git(cwd, ['branch', 'fake-host-tip']);
    git(cwd, ['commit', '--allow-empty', '-m', 'follow-up']);
    const commit = git(cwd, ['rev-parse', 'HEAD']);
    const names = {
      services,
      job: {
        id: input.id,
        parentId: null,
        createdBy: `person:${bob.id}`,
        metadata: {},
      },
    };
    const target = { ...input, commit, names };
    await assert.rejects(publish(target), /Commit .*Alice/);
    assert.equal(git(remote, ['branch', '--list', input.branch]), '');
    names.job.createdBy = `person:${alice}`;
    if (role === 'Signed-off-by') {
      await assert.rejects(publish(target), /Signed-off-by/);
    } else {
      await publish(target);
    }
  });
}

it('only exempts the live host history and the project profile', async t => {
  await using db = await createTestServices();
  const { services } = db;
  await connectAlice(services);
  const { remote, input } = await fixture(t);
  const { cwd } = input.options;
  git(remote, ['switch', '-qc', 'alice']);
  git(remote, [
    'commit',
    '--allow-empty',
    '--author',
    'Alice <alice@example.org>',
    '-m',
    'shared',
  ]);
  git(cwd, ['fetch', '-q', 'origin', 'alice']);
  git(remote, ['commit', '--allow-empty', '-m', 'advanced']);
  git(cwd, [
    'merge',
    '--allow-unrelated-histories',
    '--no-ff',
    '-m',
    'merge',
    'FETCH_HEAD',
  ]);
  git(cwd, [
    'commit',
    '--allow-empty',
    '--author',
    'Alice <other@example.org>',
    '-m',
    'work',
  ]);
  const names = { services, identity: { email: 'other@example.org' } };
  const target = { ...input, commit: git(cwd, ['rev-parse', 'HEAD']), names };
  await assert.rejects(
    publish({ ...target, names: { services } }),
    /^\S+: Commit [a-f0-9]{12} names Alice as its author\. If Alice made this commit, have them push it to the repository first\. Otherwise run the job again/
  );
  await publish(target);
});

it('lets projects without a profile go on committing as the configured user', async t => {
  await using db = await createTestServices();
  const { services } = db;
  const gitUser = { name: 'Alice', email: 'other@example.org' };
  await services.settings.update('executor', { gitUser });
  await connectAlice(services);
  const { input } = await fixture(t);
  const { cwd } = input.options;
  git(cwd, [
    '-c',
    'user.email=other@example.org',
    'commit',
    '--allow-empty',
    '-m',
    'work',
  ]);
  const commit = git(cwd, ['rev-parse', 'HEAD']);
  const identity = { email: 'bot@example.org' };
  await assert.rejects(
    publish({ ...input, commit, names: { services, identity } }),
    /names Alice as its author/
  );
  await publish({ ...input, commit, names: { services, identity: null } });
});

it('finds a name behind a claimed encoding, a carriage return or a fold', async t => {
  await using db = await createTestServices();
  const { services } = db;
  await connectAlice(services);
  const { input } = await fixture(t);
  const { cwd } = input.options;
  const start = git(cwd, ['rev-parse', 'HEAD']);
  for (const [args, refusal] of /** @type {[string[], RegExp][]} */ ([
    [
      [
        '-c',
        'i18n.commitEncoding=IBM037',
        'commit',
        '--author=Alice <alice@example.org>',
        '-m',
        'work',
      ],
      /Alice as its author/,
    ],
    [
      ['commit', '--author=Some\rbody <alice@example.org>', '-m', 'work'],
      /Alice as its author/,
    ],
    [
      ['commit', '-m', 'work\n\nCo-authored-by: Alice\n <alice@example.org>'],
      /Alice as its co-author/,
    ],
  ])) {
    git(cwd, ['reset', '--hard', start]);
    git(cwd, [...args, '--allow-empty']);
    const commit = git(cwd, ['rev-parse', 'HEAD']);
    await assert.rejects(
      publish({ ...input, commit, names: { services } }),
      refusal
    );
  }
});

it('tells a quoted trailer from one that counts', async t => {
  await using db = await createTestServices();
  const { services } = db;
  await connectAlice(services);
  const { input } = await fixture(t);
  const { cwd } = input.options;
  const alice = 'Alice <alice@example.org>';
  const example = `For example:\n\n    Co-authored-by: ${alice}\n    Signed-off-by: ${alice}`;
  const start = git(cwd, ['rev-parse', 'HEAD']);
  for (const [text, refusal] of /** @type {[string, RegExp|null][]} */ ([
    [example, null],
    [`${example}\n\nThe end.`, null],
    [`Add\n\nSigned-off-by: ${alice}\n\nat the end of it.`, null],
    [`Co-authored-by: ${alice}\n\nThe end.`, /Alice as its co-author/],
    [`${example}\n\nSigned-off-by: ${alice}`, /only Alice can add/],
    [`Body\n---\nMore\n\nSigned-off-by: ${alice}`, /only Alice can add/],
  ])) {
    git(cwd, ['reset', '--hard', start]);
    git(cwd, ['commit', '--allow-empty', '-m', `work\n\n${text}`]);
    const target = {
      ...input,
      commit: git(cwd, ['rev-parse', 'HEAD']),
      names: { services },
    };
    if (refusal) {
      await assert.rejects(publish(target), refusal);
    } else {
      await publish(target);
      git(input.project.source.slice('file://'.length), [
        'branch',
        '-D',
        input.branch,
      ]);
    }
  }
});

it('knows a pushed commit below a moved tip in a clone without all files', async t => {
  await using db = await createTestServices();
  const { services } = db;
  await connectAlice(services);
  const { remote, input } = await fixture(t);
  /** @param {string} text - Content of the next commit */
  const change = async text => {
    await mkdir(join(remote, 'folder'), { recursive: true });
    await writeFile(join(remote, 'folder', 'file'), text);
    git(remote, ['add', '.']);
    git(remote, ['commit', '--author=Alice <alice@example.org>', '-m', text]);
  };
  git(remote, ['config', 'uploadpack.allowFilter', 'true']);
  await change('first');
  await change('second');
  git(remote, ['switch', '-qc', 'alice']);
  await change('shared');
  const cwd = await repo(t);
  git(cwd, [
    'clone',
    '-q',
    '--filter=blob:none',
    '--no-checkout',
    input.project.source,
    'clone',
  ]);
  const clone = join(cwd, 'clone');
  git(clone, ['reset', '-q', '--soft', 'origin/alice']);
  git(clone, ['commit', '--allow-empty', '-m', 'job work']);
  await change('later');
  git(remote, ['switch', '-q', 'main']);
  const commit = git(clone, ['rev-parse', 'HEAD']);
  const options = { ...input.options, cwd: clone };
  await publish({ ...input, options, commit, names: { services } });
  assert.equal(git(remote, ['rev-parse', input.branch]), commit);
});

it('goes by the requester when two people confirmed one address', async t => {
  await using db = await createTestServices();
  const { services } = db;
  await connectAlice(services);
  const twin = await connectAlice(services, 'Bob');
  const { input } = await fixture(t);
  const { cwd } = input.options;
  git(cwd, [
    'commit',
    '--allow-empty',
    '--author=Bob <alice@example.org>',
    '-m',
    'work',
  ]);
  const job = {
    id: input.id,
    parentId: null,
    createdBy: `person:${twin}`,
    metadata: {},
  };
  const commit = git(cwd, ['rev-parse', 'HEAD']);
  await publish({ ...input, commit, names: { services, job } });
});

it('reads a merge that brings in more text than one answer of Git holds', async t => {
  await using db = await createTestServices();
  const { services } = db;
  await connectAlice(services);
  const { input } = await fixture(t);
  const { cwd } = input.options;
  const text = `${'x'.repeat(16_000)}\n`;
  const stream = Array.from({ length: 1100 }, (_, i) => {
    const who = i ? 'Up <up@example.org>' : 'Alice <alice@example.org>';
    return `commit refs/heads/upstream\nauthor ${who} 1700000000 +0000\ncommitter Up <up@example.org> 1700000000 +0000\ndata ${text.length}\n${text}\n`;
  }).join('');
  await run(['fast-import', '--quiet'], { ...input.options, input: stream });
  const commit = git(cwd, ['rev-parse', 'upstream']);
  await assert.rejects(
    publish({ ...input, commit, names: { services } }),
    /names Alice as its author/
  );
});

it('counts an address of a private host for its SSH port too', async t => {
  await using db = await createTestServices();
  const { services } = db;
  const { id } = await services.people.create({
    name: 'Alice',
    roles: ['member'],
  });
  const mine = services.git.of(id);
  const account = await mine.createAccount({
    label: 'work',
    host: 'git.example.com',
    hostType: 'gitlab',
    method: 'token',
    secret: 'fake-login',
  });
  await mine.recordAccountCheck(account.id, {
    check: { status: 'ok', at: 1, detail: 'ok' },
    emails: ['bob@example.org'],
  });
  const { input } = await fixture(t);
  const { cwd } = input.options;
  git(cwd, [
    'commit',
    '--allow-empty',
    '--author=Alice <bob@example.org>',
    '-m',
    'work',
  ]);
  const head = git(cwd, ['rev-parse', 'HEAD']);
  const range = { head, tips: [git(cwd, ['rev-parse', 'HEAD^'])] };
  /** @param {string} source - Remote
   * @returns {Promise<void>} */
  const check = source =>
    assertNames(input.options, { services, source }, range);
  await assert.rejects(
    check('ssh://git@git.example.com:2222/a/b.git'),
    /Alice/
  );
  await check('git@github.com:a/b.git');
});

it('limits agent attribution to an unshared requester', async t => {
  await using db = await createTestServices();
  const { services } = db;
  const alice = await connectAlice(services);
  const { input } = await fixture(t);
  const { cwd } = input.options;
  git(cwd, [
    'commit',
    '--allow-empty',
    '--author',
    'Alice <alice@example.org>',
    '-m',
    'work',
  ]);
  const names = {
    services,
    job: {
      id: input.id,
      parentId: null,
      createdBy: 'token:orchestrator',
      requesterPersonId: alice,
      metadata: {},
    },
  };
  const target = { ...input, names, commit: git(cwd, ['rev-parse', 'HEAD']) };
  const request = await services.requests.post({
    title: 'request',
    source: 'mcp',
    text: 'hello',
    fromLabel: 'client',
  });
  await assert.rejects(publish(target), /Alice/);
  await services.requests.close(request.id, { by: 'test' });
  await assert.rejects(publish(target), /Alice/);
  db.clock.advance(86_400_001);
  await publish(target);
  await services.people.create({ name: 'Bob', roles: ['member'] });
  git(cwd, [
    'commit',
    '--allow-empty',
    '--author',
    'Alice <alice@example.org>',
    '-m',
    'new',
  ]);
  await assert.rejects(
    publish({ ...target, commit: git(cwd, ['rev-parse', 'HEAD']) }),
    /Alice/
  );
});

for (const method of ['keep', 'squash', 'rebase']) {
  it(`checks new identities on a ${method} candidate`, async t => {
    await using db = await createTestServices();
    const { services } = db;
    await connectAlice(services);
    const {
      input: { options },
    } = await fixture(t);
    const { cwd } = options;
    const expected = git(cwd, ['rev-parse', 'HEAD^']);
    const reviewed = git(cwd, ['rev-parse', 'HEAD']);
    const tree = git(cwd, ['rev-parse', 'HEAD^{tree}']);
    const head = git(cwd, [
      '-c',
      'user.email=alice@example.org',
      'commit-tree',
      tree,
      '-p',
      expected,
      ...(method === 'keep' ? ['-p', reviewed] : []),
      '-m',
      'job work',
    ]);
    await assert.rejects(
      assertCandidate(
        options,
        { expected, reviewed, reviewedBase: expected, head, method },
        { services }
      ),
      /Alice/
    );
  });
}

for (const method of ['keep', 'direct', 'rebase', 'squash']) {
  it(`lands the sign-off of a reviewed commit with ${method}`, async t => {
    await using db = await createTestServices();
    const { services } = db;
    await connectAlice(services);
    const {
      input: { options },
    } = await fixture(t);
    const { cwd } = options;
    const signed = 'work\n\nSigned-off-by: Alice <alice@example.org>';
    const start = git(cwd, ['rev-parse', 'HEAD']);
    git(cwd, [
      'commit',
      '--allow-empty',
      '--author=Alice <alice@example.org>',
      '-m',
      signed,
    ]);
    const reviewed = git(cwd, ['rev-parse', 'HEAD']);
    git(cwd, ['reset', '--hard', start]);
    const range = { method, reviewed, reviewedBase: start };
    // A replayed commit keeps the time of its original.
    const written = git(cwd, ['log', '-1', '--format=%aI', reviewed]);
    /** @param {string[]} parents - Commits below it
     * @param {string} message - What it says
     * @returns {string} A candidate */
    const build = (parents, message) =>
      git(
        cwd,
        [
          '-c',
          'author.name=Alice',
          '-c',
          'author.email=alice@example.org',
          'commit-tree',
          `${start}^{tree}`,
          ...parents.flatMap(parent => ['-p', parent]),
          '-m',
          message,
        ],
        { GIT_AUTHOR_DATE: written }
      );
    git(cwd, ['commit', '--allow-empty', '-m', 'target moved']);
    const moved = git(cwd, ['rev-parse', 'HEAD']);
    const expected = method === 'direct' ? start : moved;
    const parents = method === 'keep' ? [moved, reviewed] : [moved];
    const head = method === 'direct' ? reviewed : build(parents, signed);
    await assertCandidate(options, { ...range, expected, head }, { services });
    if (method === 'direct') {
      return;
    }
    const added = 'work\n\nSigned-off-by: Alice <other@example.org>';
    await assert.rejects(
      assertCandidate(
        options,
        { ...range, expected, head: build(parents, added) },
        { services }
      ),
      /Signed-off-by that only Alice can add.*Retry the entry/
    );
  });
}

it('keeps refused work saved through review recovery and Push', async t => {
  const h = await createExecutorHarness();
  const executor = h.executor();
  cleanupExecutors(t, h, executor);
  const remote = await repo(t);
  const { services } = h;
  await connectAlice(services);
  await services.projects.create({
    name: 'demo',
    sourceKind: 'git',
    source: `file://${remote}`,
    pushBranches: true,
    setupCommand:
      "echo work > work; git add work; git -c user.name=Bob -c user.email=bob@example.org commit --author='Alice <alice@example.org>' -m work",
  });
  const { id } = await services.queue.enqueue(
    { project: 'demo', title: 'work', prompt: 'work', provider: 'claude' },
    { by: 'test' }
  );
  await executor.start();
  const done = await waitForState(services, id, [
    'succeeded',
    'failed',
    'parked',
  ]);
  assert.equal(done.state, 'succeeded', done.error ?? '');
  assert.match(done.pushError ?? '', /Alice/);
  assert.ok(done.metadata.commit);
  await services.reviews.tick();
  h.clock.advance(300000);
  let attempts = 0;
  await services.reviews.recoverPushes(h.nodeId, job => {
    attempts++;
    return pushJob(h.ctx, job);
  });
  assert.equal(attempts, 1);
  await assert.rejects(pushJob(h.ctx, id), /Alice/);
  assert.equal(git(remote, ['branch', '--list', `vespiary/${id}`]), '');
});

it('uses the recorded origin of an agent split or follow-up only while unshared', async t => {
  await using db = await createTestServices();
  const { services } = db;
  const alice = await connectAlice(services);
  const { input } = await fixture(t);
  await services.projects.create({
    name: 'demo',
    sourceKind: 'git',
    source: input.project.source,
  });
  const work = { project: 'demo', title: 'work', prompt: 'work' };
  const parent = await services.queue.enqueue(work, { by: `person:${alice}` });
  const { cwd } = input.options;
  for (const [by, link] of /** @type {const} */ ([
    [`job:${parent.id}`, { followUpOf: parent.id }],
    ['token:orchestrator', { parent: parent.id }],
    ['token:orchestrator', { followUpOf: parent.id }],
  ])) {
    git(cwd, [
      'commit',
      '--allow-empty',
      '--author',
      'Alice <alice@example.org>',
      '-m',
      'work',
    ]);
    const commit = git(cwd, ['rev-parse', 'HEAD']);
    const job = await services.queue.enqueue({ ...work, ...link }, { by });
    const target = {
      ...input,
      commit,
      names: { services, job },
      id: job.id,
      branch: `vespiary/${job.id}`,
    };
    const request = await services.requests.post({
      title: 'request',
      source: 'mcp',
      text: 'hello',
      fromLabel: 'client',
    });
    await assert.rejects(publish(target), /Alice/);
    await services.requests.close(request.id, { by: 'test' });
    db.clock.advance(86_400_001);
    await publish(target);
  }
});
