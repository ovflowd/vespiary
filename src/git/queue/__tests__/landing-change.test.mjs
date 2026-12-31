/** @import { LandingChange } from '#services/decision-types.d.ts' */
/** @import { GitAccountRecord } from '../../types.d.ts' */
/** @import { Lane, Entry as EntryType } from '../types.d.ts' */
/** @import { Digest } from '../digest.mjs' */

import assert from 'node:assert/strict';
import { it } from 'node:test';

import { MAX_SUMMARY_DETAIL } from '#services/constants.mjs';
import { viewApprovals } from '#services/list-view.mjs';
import { createTestServices } from '#test/services.mjs';

import { installationBase, relativeRepository } from '../../hosts.mjs';
import { landingRange } from '../batch.mjs';
import { waitingEntry } from '../edit-entry.mjs';
import {
  checkLandingChoice,
  fileDecision,
  landingDecision,
} from '../landing-decision.mjs';
import { lanes } from '../merge.mjs';
import { comparison, projectPage, repositoryPage } from '../policy.mjs';
import { readLane, saveLane } from '../state.mjs';

/** @import { Approval } from '#services/types.d.ts' */
/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import {GitAccount} from '../../types.d.ts' */
/** @import {Entry} from '../merge.mjs' */

const base = 'c'.repeat(40);
const head = 'b'.repeat(40);
const GITHUB = `https://github.com/acme/web/compare/${base}...${head}`;

/**
 * A connected account as far as an address depends on it.
 *
 * @param {'github'|'gitlab'|'gitea'|'generic'} hostType
 * @param {string} baseUrl - Where people open the host
 * @returns {{ host: string; hostType: 'github' | 'gitlab' | 'gitea' | 'generic'; apiUrl: null; connection: any; }}
 */
const account = (hostType, baseUrl) => ({
  host: new URL(baseUrl).host,
  hostType,
  apiUrl: null,
  connection: /** @type {any} */ ({ baseUrl }),
});

/**
 * @param {string} source - Repository URL
 * @param {Pick<GitAccount,'host'|'hostType'|'apiUrl'|'connection'>[]} [accounts]
 * @returns {LandingChange | null}
 */
const changeAt = (source, accounts) =>
  comparison(repositoryPage(source, accounts), { base, head });

for (const [source, host, url] of [
  ['https://github.com/acme/web', 'GitHub', GITHUB],
  ['https://github.com/acme/web.git', 'GitHub', GITHUB],
  ['https://GitHub.com/acme/web.git/', 'GitHub', GITHUB],
  ['https://www.github.com/acme/web.git', 'GitHub', GITHUB],
  ['git@github.com:acme/web.git', 'GitHub', GITHUB],
  ['ssh://git@github.com/acme/web.git', 'GitHub', GITHUB],
  ['ssh://git@github.com:22/acme/web.git', 'GitHub', GITHUB],
  ['ssh://git@ssh.github.com:443/acme/web.git', 'GitHub', GITHUB],
  ['git://github.com/acme/web.git', 'GitHub', GITHUB],
  [
    'https://gitlab.com/group/sub/web.git',
    'GitLab',
    `https://gitlab.com/group/sub/web/-/compare/${base}...${head}`,
  ],
  [
    'ssh://git@altssh.gitlab.com:443/group/web.git',
    'GitLab',
    `https://gitlab.com/group/web/-/compare/${base}...${head}`,
  ],
  [
    'git@codeberg.org:acme/web.git',
    'Codeberg',
    `https://codeberg.org/acme/web/compare/${base}...${head}`,
  ],
  [
    'https://gitea.com/acme/web',
    'Gitea',
    `https://gitea.com/acme/web/compare/${base}...${head}`,
  ],
  [
    'git@bitbucket.org:acme/web.git',
    'Bitbucket',
    `https://bitbucket.org/acme/web/branches/compare/${head}..${base}#diff`,
  ],
  [
    'https://github.com/acme/__init__',
    'GitHub',
    `https://github.com/acme/__init__/compare/${base}...${head}`,
  ],
]) {
  it(`shows the change of ${source} without a connected account`, () => {
    assert.deepEqual(changeAt(source), { host, url });
  });
}

for (const [source, connected, url] of /** @type {const} */ ([
  [
    'https://ghe.example.test/acme/web.git',
    account('github', 'https://ghe.example.test'),
    `https://ghe.example.test/acme/web/compare/${base}...${head}`,
  ],
  [
    'git@ghe.example.test:acme/web.git',
    account('github', 'https://ghe.example.test/'),
    `https://ghe.example.test/acme/web/compare/${base}...${head}`,
  ],
  [
    'https://git.example.test:8443/group/sub/web.git',
    account('gitlab', 'https://git.example.test:8443'),
    `https://git.example.test:8443/group/sub/web/-/compare/${base}...${head}`,
  ],
  [
    'ssh://git@git.example.test:2222/group/web.git',
    account('gitlab', 'https://git.example.test:8443'),
    `https://git.example.test:8443/group/web/-/compare/${base}...${head}`,
  ],
  [
    'https://example.test/gitlab/group/web.git',
    account('gitlab', 'https://example.test/gitlab/'),
    `https://example.test/gitlab/group/web/-/compare/${base}...${head}`,
  ],
  [
    'git@example.test:group/web.git',
    account('gitlab', 'https://example.test/gitlab'),
    `https://example.test/gitlab/group/web/-/compare/${base}...${head}`,
  ],
  [
    'https://example.test/apps/git/acme/web',
    account('gitea', 'https://example.test/apps/git'),
    `https://example.test/apps/git/acme/web/compare/${base}...${head}`,
  ],
  [
    'ssh://git@example.test:2222/acme/web.git',
    account('gitea', 'https://example.test/git'),
    `https://example.test/git/acme/web/compare/${base}...${head}`,
  ],
  [
    'http://git.lan:3000/acme/web.git',
    account('gitea', 'http://git.lan:3000'),
    `http://git.lan:3000/acme/web/compare/${base}...${head}`,
  ],
  [
    'https://example.test/gitlab/group/web.git',
    {
      host: 'example.test',
      hostType: 'gitlab',
      apiUrl: 'https://example.test/gitlab/api/v4',
    },
    `https://example.test/gitlab/group/web/-/compare/${base}...${head}`,
  ],
])) {
  it(`shows the change of ${source} on its ${connected.hostType} host`, () => {
    assert.deepEqual(changeAt(source, [connected]), {
      host: new URL(url).host,
      url,
    });
  });
}

for (const [why, source, accounts] of /** @type {const} */ ([
  ['a local folder', '/srv/git/web.git', []],
  ['a file address', 'file:///srv/git/web.git', []],
  ['a host nobody connected', 'https://git.example.test/acme/web', []],
  [
    'a host of an unknown kind',
    'https://git.example.test/acme/web',
    [account('generic', 'https://git.example.test')],
  ],
  [
    'an account of another host',
    'https://git.example.test/acme/web',
    [account('gitea', 'https://other.example.test')],
  ],
  [
    'an account on another port',
    'https://git.example.test:3000/acme/web',
    [account('gitea', 'https://git.example.test')],
  ],
  [
    'a repository outside the folder of the host',
    'https://example.test/acme/web',
    [account('gitea', 'https://example.test/git')],
  ],
  [
    'an SSH address that two hosts could have',
    'git@example.test:acme/web.git',
    [
      account('gitlab', 'https://example.test/gitlab'),
      account('gitea', 'https://example.test:3000'),
    ],
  ],
  ['a path that leaves the repository', 'git@github.com:../evil/web', []],
  ['a path that cannot be decoded', 'https://github.com/acme/%E0', []],
  ['a path that hides a query', 'https://github.com/acme/web%3Fx=1', []],
  ['a path with more parts than the host has', 'git@github.com:a/b/c', []],
  ['a host with the name of an object member', 'git@constructor:a/b', []],
])) {
  it(`has no link for ${why}`, () => {
    assert.equal(changeAt(source, [...accounts]), null);
  });
}

const NO_ADDRESSES = ['10.0.0.256', 'git.1', 'xn--a.example'];

it('lands and lists work beside accounts and projects without a readable address', async () => {
  await using t = await createTestServices();
  const { ctx, before, lane, entries } = await queueOf(
    t,
    'https://git.example.test/acme/web'
  );
  /**
   * @param {string} host @param {'github'|'gitlab'|'gitea'|'generic'} hostType
   * @returns {Promise<GitAccountRecord>}
   */
  const connect = (host, hostType) =>
    t.services.git.createAccount({
      label: `${hostType} ${host}`,
      hostType,
      host,
      method: 'token',
      secret: 'fake-secret',
    });
  for (const host of NO_ADDRESSES) {
    await connect(host, 'github');
    await connect(host, 'gitlab');
    await connect(host, 'gitea');
    await connect(host, 'generic');
  }
  await landingDecision(ctx, lane, entries[0]);
  const unknown = await t.services.approvals.get(
    String(entries[0].decisionRef)
  );
  assert.equal(landingOf(unknown).change, null);

  await connect('git.example.test', 'gitea');
  const change = {
    host: 'git.example.test',
    url: `https://git.example.test/acme/web/compare/${base}...${head}`,
  };
  await t.services.approvals.cancel(unknown.id, { by: 'cli' });
  entries[0].decisionRef = undefined;
  await landingDecision(ctx, lane, entries[0]);
  await saveLane(ctx, before, lane);
  for (const host of NO_ADDRESSES) {
    const { ctx: _ctx, ...other } = await queueOf(
      t,
      `git@${host}:acme/web.git`,
      [head],
      host
    );
    await landingDecision(ctx, other.lane, other.entries[0]);
    await saveLane(ctx, other.before, other.lane);
  }

  const listed = await lanes(ctx);
  assert.deepEqual(
    Object.fromEntries(
      listed.map(({ name, entries: [entry] }) => [name, entry.change])
    ),
    { web: change, ...Object.fromEntries(NO_ADDRESSES.map(h => [h, null])) }
  );
  const pending = await t.services.approvals.pending();
  assert.equal(viewApprovals(pending, 'summary').length, 4);
  // Other steps of a pass look up the account of the project the same way.
  const unreadable = await connect('10.0.0.257', 'gitea');
  assert.equal(
    relativeRepository(installationBase(unreadable), {
      host: 'git.example.test',
      path: 'acme/web',
    }),
    null
  );
});

it('has no link for a batch that lost its last member', async () => {
  await using t = await createTestServices();
  const { ctx, before, lane, entries } = await queueOf(
    t,
    'https://github.com/acme/web',
    [head, 'd'.repeat(40)]
  );
  lane.entries = [entries[0]];
  assert.equal(landingRange(lane, entries[0]).head, undefined);
  await landingDecision(ctx, lane, entries[0]);
  await saveLane(ctx, before, lane);
  const [listed] = await lanes(ctx);
  assert.equal(listed.entries[0].change, null);
});

it('withdraws the request of a candidate that moved', async () => {
  await using t = await createTestServices();
  const { ctx, before, lane, entries } = await queueOf(
    t,
    'https://github.com/acme/web'
  );
  const { approvals } = t.services;
  await landingDecision(ctx, lane, entries[0]);
  await saveLane(ctx, before, lane);
  const first = String(entries[0].decisionRef);
  /** @type {Entry} */
  const moved = {
    ...waitingEntry(entries[0]),
    base: head,
    candidate: 'd'.repeat(40),
    state: 'needs decision',
  };
  const next = { ...lane, entries: [moved] };
  await landingDecision(ctx, next, moved);
  await saveLane(ctx, lane, next);
  const old = await approvals.get(first);
  assert.equal(old.state, 'cancelled');
  assert.equal(old.decidedBy, 'merge-queue');
  const open = await approvals.pending();
  assert.deepEqual(
    open.map(({ ref }) => ref),
    [moved.decisionRef]
  );

  await saveLane(ctx, next, { ...next, entries: [] });
  const none = await approvals.pending();
  assert.deepEqual(none, []);
});

it('compares complete commit ids of either length only', () => {
  const page = repositoryPage('https://github.com/acme/web');
  const long = { base: '1'.repeat(64), head: '2'.repeat(64) };
  assert.equal(
    comparison(page, long)?.url,
    `https://github.com/acme/web/compare/${long.base}...${long.head}`
  );
  for (const range of [
    {},
    { base },
    { base, head: head.slice(0, 12) },
    { base, head: long.head },
    { base: 'main', head },
    { base, head: `${'b'.repeat(39)}\n` },
    { base, head: 'B'.repeat(40) },
  ]) {
    assert.equal(comparison(page, range), null, JSON.stringify(range));
  }
});

it('prefers the account of the project where two hosts share a name', async () => {
  await using t = await createTestServices();
  const { git, projects } = t.services;
  const project = await projects.create({
    name: 'web',
    sourceKind: 'git',
    source: 'git@example.test:acme/web.git',
  });
  /**
   * @param {'gitlab'|'gitea'} hostType @param {string} apiUrl
   * @returns {Promise<GitAccountRecord>}
   */
  const connect = (hostType, apiUrl) =>
    git.createAccount({
      label: hostType,
      hostType,
      host: 'example.test',
      apiUrl,
      method: 'token',
      secret: 'fake-secret',
    });
  await connect('gitlab', 'https://example.test/gitlab/api/v4');
  const only = await projectPage(t, project);
  assert.equal(only?.url, 'https://example.test/gitlab/acme/web');
  const gitea = await connect('gitea', 'https://example.test/git/api/v1');
  const unclear = await projectPage(t, project);
  assert.equal(unclear, null);
  await git.setMapping(project.id, { accountId: gitea.id });
  const mapped = await projectPage(t, project);
  assert.equal(mapped?.url, 'https://example.test/git/acme/web');
});

/**
 * A project with a merge queue and checked candidates that need a decision.
 *
 * @param {Awaited<ReturnType<typeof createTestServices>>} t - Real services
 * @param {string} source - Repository URL
 * @param {string[]} candidates - One entry each, on the one before it
 * @param {string} name - Project
 * @returns {Promise<{ ctx: ModuleContext; before: Lane; lane: { entries: EntryType[]; project: string; name: string; base: string; key: string; terms: string; paused: boolean; pauseReason?: string; automatic?: boolean; grant?: { actor: string; until: number; since: number; }; digest?: Digest; }; entries: EntryType[]; }>}
 */
const queueOf = async (t, source, candidates = [head], name = 'web') => {
  const ctx = /** @type {ModuleContext} */ (/** @type {unknown} */ (t));
  const project = await t.services.projects.create({
    name,
    sourceKind: 'git',
    source,
    defaultBranch: 'main',
    pushBranches: true,
    providerOverrides: { mergeQueue: { enabled: true } },
  });
  const before = await readLane(ctx, project);
  /** @type {Entry[]} */
  const entries = [];
  for (const [index, candidate] of candidates.entries()) {
    const job = await t.services.queue.enqueue(
      { project: project.id, title: `Work ${index}`, prompt: 'Do it.' },
      { by: 'person:author' }
    );
    const parent = entries.at(-1);
    entries.push({
      id: job.id,
      head: 'a'.repeat(40),
      candidate,
      base: parent?.candidate ?? base,
      checkedHead: candidate,
      checkedBase: parent?.candidate ?? base,
      reviewedAt: t.clock.now(),
      review: `review${index}`,
      priority: 0,
      depends: [],
      state: 'needs decision',
      requester: 'person:author',
      author: 'person:author',
      ...(parent && { stackedOn: parent.id, leader: entries[0].id }),
    });
  }
  if (entries.length > 1) {
    entries[0].batch = {
      ids: entries.map(e => e.id),
      opened: 0,
      sealed: true,
      passed: { base, head: String(candidates.at(-1)) },
    };
  }
  return { ctx, before, lane: { ...before, entries }, entries };
};

/**
 * @param {Approval} approval
 * @returns {any}
 */
const landingOf = approval => /** @type {any} */ (approval.detail).landing;

it('attaches the comparison of the entry to its decision and to the queue', async () => {
  await using t = await createTestServices();
  const { ctx, before, lane, entries } = await queueOf(
    t,
    'git@github.com:acme/web.git'
  );
  const change = { host: 'GitHub', url: GITHUB };
  await landingDecision(ctx, lane, entries[0]);
  const approval = await t.services.approvals.get(
    String(entries[0].decisionRef)
  );
  assert.deepEqual(landingOf(approval).change, change);
  assert.equal(landingOf(approval).quoted, false);
  await saveLane(ctx, before, lane);
  const [listed] = await lanes(ctx);
  assert.deepEqual(listed.entries[0].change, change);
});

it('says so when no host shows the change', async () => {
  await using t = await createTestServices();
  const { ctx, before, lane, entries } = await queueOf(
    t,
    'file:///srv/git/web.git'
  );
  await landingDecision(ctx, lane, entries[0]);
  const approval = await t.services.approvals.get(
    String(entries[0].decisionRef)
  );
  assert.equal(landingOf(approval).change, null);
  assert.deepEqual(landingOf(approval).commits, { base, head });
  await saveLane(ctx, before, lane);
  const [listed] = await lanes(ctx);
  assert.equal(listed.entries[0].change, null);
  assert.deepEqual(listed.entries[0].commits, { base, head });
});

it('shows every member of a batch all that the push lands', async () => {
  await using t = await createTestServices();
  const tip = 'e'.repeat(40);
  const { ctx, before, lane, entries } = await queueOf(
    t,
    'https://github.com/acme/web',
    [head, 'd'.repeat(40), tip]
  );
  const url = `https://github.com/acme/web/compare/${base}...${tip}`;
  for (const entry of entries) {
    assert.deepEqual(landingRange(lane, entry), { base, head: tip });
    await landingDecision(ctx, lane, entry);
    const approval = await t.services.approvals.get(String(entry.decisionRef));
    assert.equal(landingOf(approval).change.url, url);
  }
  await saveLane(ctx, before, lane);
  const [listed] = await lanes(ctx);
  assert.deepEqual(
    listed.entries.map(e => e.change?.url),
    [url, url, url]
  );
});

it('takes neither the link nor its ids from the words of the orchestrator', async () => {
  await using t = await createTestServices();
  const { ctx, before, lane, entries } = await queueOf(
    t,
    'https://github.com/acme/web'
  );
  await saveLane(ctx, before, lane);
  const fake = 'https://evil.example/acme/web/compare/x...y';
  const approval = await fileDecision(
    ctx,
    {
      title: `See the change on GitHub: ${fake}`,
      context: `[See the change on GitHub](${fake})`,
      expires_in: 3600,
      work_ref: entries[0].id,
      options: [
        {
          label: 'Land it',
          consequence: fake,
          action: { type: 'land', workItem: entries[0].id, sha: head },
        },
        { label: 'Later', consequence: 'Nothing lands.' },
      ],
    },
    {
      by: 'token:orchestrator',
      landing: {
        key: 'x',
        base: 'main',
        change: { host: 'GitHub', url: fake },
        quoted: false,
      },
    }
  );
  assert.deepEqual(landingOf(approval).change, { host: 'GitHub', url: GITHUB });
  assert.equal(landingOf(approval).quoted, true);
  const [listed] = viewApprovals([approval], 'summary');
  // A list cuts other details of this size.
  const size = JSON.stringify(landingOf(approval)).length;
  assert.ok(size > MAX_SUMMARY_DETAIL);
  assert.deepEqual(landingOf(listed), landingOf(approval));
});

it('asks again for a landing that waits since before it had a link', async () => {
  await using t = await createTestServices();
  const { approvals } = t.services;
  const { ctx, lane, entries } = await queueOf(
    t,
    'https://github.com/acme/web'
  );
  const [entry] = entries;
  await landingDecision(ctx, lane, entry);
  const first = await approvals.get(String(entry.decisionRef));
  const { change: _change, ...landing } = landingOf(first);
  await t.store.run('UPDATE approvals SET detail = ? WHERE id = ?', [
    JSON.stringify({ ...first.detail, landing }),
    first.id,
  ]);
  const unlinked = await approvals.get(first.id);
  await assert.rejects(
    checkLandingChoice(ctx, unlinked, 'Land tested commit', 'person:owner'),
    { code: 'E_CONFLICT', message: /no link to the change/ }
  );
  await landingDecision(ctx, lane, entry);
  const old = await approvals.get(first.id);
  assert.equal(old.state, 'cancelled');
  assert.notEqual(entry.decisionRef, first.ref);
  const asked = await approvals.get(String(entry.decisionRef));
  assert.equal(asked.state, 'pending');
  assert.equal(landingOf(asked).change.url, GITHUB);
  const { decisionRef } = entry;
  await landingDecision(ctx, lane, entry);
  assert.equal(entry.decisionRef, decisionRef);
});

it('finds the request of a pass that could not save its queue', async () => {
  await using t = await createTestServices();
  const { approvals } = t.services;
  const {
    ctx,
    lane,
    entries: [entry],
  } = await queueOf(t, 'https://github.com/acme/web');
  await landingDecision(ctx, lane, entry);
  await t.store.run("UPDATE jobs SET base_ref='next' WHERE id=?", [entry.id]);
  const lost = structuredClone(entry);
  await landingDecision(ctx, lane, lost);
  const stale = await approvals.get(String(entry.decisionRef));
  assert.equal(stale.state, 'cancelled');
  await landingDecision(ctx, lane, entry);
  assert.equal(entry.decisionRef, lost.decisionRef);
  const asked = await approvals.get(String(entry.decisionRef));
  assert.equal(asked.state, 'pending');
});

for (const target of ['release/basic', 'release/stable']) {
  it(`retains a pending branch warning across queue passes (${target})`, async () => {
    await using t = await createTestServices();
    const {
      ctx,
      lane,
      entries: [entry],
    } = await queueOf(t, 'git@github.com:acme/web.git');
    lane.base = target;
    await landingDecision(ctx, lane, entry);
    const initial = entry.decisionRef;
    assert.ok(initial);
    const approval = await t.services.approvals.get(initial);
    if (target === 'release/basic') {
      assert.match(JSON.stringify(approval.detail.context), /\[redacted\]/);
    }
    for (let i = 0; i < 2; i++) {
      await landingDecision(ctx, lane, entry);
      assert.equal(entry.decisionRef, initial);
      const waiting = await t.services.approvals.get(initial);
      assert.equal(waiting.state, 'pending');
    }
    await t.store.run("UPDATE jobs SET base_ref='next' WHERE id=?", [entry.id]);
    await landingDecision(ctx, lane, entry);
    assert.notEqual(entry.decisionRef, initial);
    const stale = await t.services.approvals.get(initial);
    assert.equal(stale.state, 'cancelled');
  });
}
