import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { tempDirectory } from '#test/temp.mjs';

import { cli } from './fixtures/cli.mjs';
import { d, fails, json, ok } from './fixtures/command-daemon.mjs';

it('shows the remote URL as an accounts login option', async () => {
  const help = await cli(['accounts', 'login', '--help']);
  assert.match(
    help.stdout,
    /vespiary accounts login acc_123 --url https:\/\/vespiary\.example/
  );
});

describe('projects, people and accounts', () => {
  it('manages projects', async () => {
    const created = await json([
      'projects',
      'add',
      'web',
      '--git',
      'git@github.com:org/web.git',
      '--branch',
      'main',
      '--setup',
      'npm ci',
      '--label',
      'gpu,linux',
    ]);
    assert.equal(created.name, 'web');
    assert.deepEqual(created.labels, ['gpu', 'linux']);
    const both = await fails([
      'projects',
      'add',
      'both',
      '--git',
      'x',
      '--path',
      '.',
    ]);
    assert.match(both, /exactly one of/);
    const updated = await json(['projects', 'set', 'web', 'branch', 'develop']);
    assert.equal(updated.defaultBranch, 'develop');
    await ok(['projects', 'set', 'web', 'push', 'off']);
    const shown = await json(['projects', 'show', 'web']);
    assert.equal(shown.pushBranches, false);
    const patterns = ['projects', 'set', 'web', 'jobBranchPatterns'];
    const named = await json([...patterns, 'feat/ui-*, fix/api-*']);
    assert.deepEqual(named.providerOverrides.jobBranchPatterns, [
      'feat/ui-*',
      'fix/api-*',
    ]);
    const cleared = await json([...patterns, 'null']);
    assert.deepEqual(cleared.providerOverrides.jobBranchPatterns, []);
    const badKey = await fails(['projects', 'set', 'web', 'colour', 'blue']);
    assert.match(badKey, /colour/);
    const list = await ok(['projects', 'ls']);
    assert.match(list.stdout, /web/);
    await ok(['projects', 'rm', 'web', '--yes']);
    const gone = await fails(['projects', 'show', 'web']);
    assert.match(gone, /not found/);
  });

  it('manages people and their chat identities', async () => {
    const person = await json([
      'people',
      'add',
      'Alice',
      '--role',
      'owner,approver',
      '--identity',
      'telegram:123456',
    ]);
    assert.deepEqual(person.roles, ['owner', 'approver']);
    const linking = await ok(['people', 'link', 'Alice', 'slack', 'U0123']);
    assert.match(
      linking.stderr,
      /no slack channel is set up, so Vespiary neither hears nor reaches slack:U0123; add one with `vespiary messaging add slack`/
    );
    const linked = await json(['people', 'show', 'Alice']);
    assert.deepEqual(linked.identities, {
      telegram: ['123456'],
      slack: ['U0123'],
    });
    await ok(['people', 'unlink', 'Alice', 'telegram', '123456']);
    await ok(['people', 'set', 'Alice', 'preferDm', 'on']);
    const updated = await json(['people', 'show', 'Alice']);
    assert.equal(updated.preferDm, true);
    assert.deepEqual(updated.identities, { slack: ['U0123'] });
    const code = await json(['people', 'link-code', 'Alice', '--ttl', '30m']);
    assert.equal(typeof code.code, 'string');
    const badRole = await fails(['people', 'add', 'Eve', '--role', 'emperor']);
    assert.match(badRole, /role/);
    await using folder = await tempDirectory('project-');
    const site = await ok(['projects', 'add', 'site', '--path', folder.path]);
    assert.match(site.stdout, /only for jobs you trust; --git <url> is safer/);
    const overlap = await ok([
      'projects',
      'add',
      'copy',
      '--path',
      folder.path,
    ]);
    assert.match(overlap.stderr, /overlaps site/);
    const refused = await fails(['projects', 'add', 'own', '--path', '.']);
    assert.match(refused, /Vespiary's data or config folder/);
    const bob = await json([
      'people',
      'add',
      'Bob',
      '--role',
      'member',
      '--alias',
      'Bobby,B',
      '--description',
      'Designer',
      '--allow',
      'ask,request',
      '--projects',
      'site',
      '--chats',
      'group',
    ]);
    assert.deepEqual(bob.aliases, ['Bobby', 'B']);
    assert.equal(bob.description, 'Designer');
    assert.deepEqual(bob.permissions, {
      actions: ['ask', 'request'],
      projects: ['site'],
      chats: ['group'],
      channels: null,
    });
    await ok(['people', 'set', 'bobby', 'aliases', 'Rob']);
    await ok(['people', 'set', 'Rob', 'description', '-']);
    const allowed = await ok(['people', 'allow', 'Bob', 'none']);
    assert.match(allowed.stdout, /Bob may nothing; every project/);
    const scoped = await json([
      'people',
      'allow',
      'Bob',
      'approve',
      '--channels',
      'wa',
      '--projects',
      'all',
    ]);
    assert.deepEqual(scoped.permissions.channels, ['wa']);
    assert.equal(scoped.permissions.projects, null);
    const reset = await json(['people', 'allow', 'Bob', 'default']);
    assert.equal(reset.permissions, null);
    assert.deepEqual(reset.aliases, ['Rob']);
    assert.equal(reset.description, '');
    const observes = await ok(['people', 'set', 'Bob', 'roles', 'observer']);
    assert.match(
      observes.stdout,
      /Bob is an observer and may ask; every project; DMs and groups/
    );
    const member = await ok(['people', 'set', 'Bob', 'roles', 'member']);
    assert.match(
      member.stdout,
      /Bob is a member and may ask, request; every project/
    );
    const listed = await ok(['people', 'ls']);
    assert.match(listed.stdout, /ask, request; every project/);
    const badAction = await fails(['people', 'allow', 'Bob', 'fly']);
    assert.match(badAction, /permission/);
    const roles = await ok(['people', 'roles']);
    assert.match(roles.stdout, /developer\s+ask, request/);
    const placed = await ok([
      'people',
      'groups',
      'Bob',
      'developer',
      '--project',
      'site',
    ]);
    assert.match(placed.stdout, /Bob in site: .*Developer/);
    const members = await ok(['projects', 'members', 'site']);
    assert.match(members.stdout, /Developer/);
    const removed = await ok([
      'people',
      'groups',
      'Bob',
      'none',
      '--project',
      'site',
    ]);
    assert.match(removed.stdout, /Bob in site: Triage \(every project\)\n/);
    await ok(['people', 'rm', 'Bob', '--yes']);
    await ok(['projects', 'rm', 'site', '--yes']);
    const lastOwner = await fails(['people', 'rm', 'Alice', '--yes']);
    assert.match(lastOwner, /Alice is the last owner/);
    const demoted = await fails(['people', 'set', 'Alice', 'roles', 'member']);
    assert.match(demoted, /last owner/);
    await ok(['people', 'add', 'Carol', '--role', 'owner']);
    await ok(['people', 'rm', 'Alice', '--yes']);
  });

  it('manages accounts without ever printing a credential', async () => {
    const created = await ok(
      [
        'accounts',
        'add',
        '--accept-terms',
        'codex',
        '--label',
        'work',
        '--api-key',
        'env:OPENAI_KEY',
        '--weight',
        '2',
        '--json',
      ],
      {}
    );
    assert.doesNotMatch(created.stdout, /sk-test-openai-123/);
    const account = created.json();
    assert.equal(account.provider, 'codex');
    assert.equal(account.weight, 2);
    const login = await json([
      'accounts',
      'add',
      '--accept-terms',
      'claude',
      '--label',
      'laptop',
      '--cli-login',
    ]);
    assert.equal(login.authKind, 'cli_login');
    const noCredential = await fails([
      'accounts',
      'add',
      '--accept-terms',
      'grok',
    ]);
    assert.match(noCredential, /--api-key|--oauth-token|--cli-login/);
    await ok(['accounts', 'disable', 'codex/work']);
    const shown = await json(['accounts', 'show', 'codex/work']);
    assert.equal(shown.id, account.id);
    const list = await json(['accounts', 'ls']);
    const work = list.accounts.find(
      (/** @type {any} */ a) => a.label === 'work'
    );
    assert.equal(work.enabled, false);
    assert.deepEqual(work.usageWindows, []);
    assert.doesNotMatch(JSON.stringify(list), /sk-test-openai-123/);
    await d.services.usageWindows.record({
      provider: 'codex',
      accountId: work.id,
      windows: [
        {
          kind: 'weekly',
          usedPercent: 64.4,
          resetsAt: Date.now() + 3 * 60 * 60_000,
          windowMinutes: 10_080,
          observedAt: Date.now(),
        },
      ],
    });
    const table = await ok(['accounts', 'ls']);
    assert.match(table.stdout, /WEEK/);
    assert.doesNotMatch(table.stdout, /64% \(in 3h\)/);
    const limits = await ok(['usage', 'limits']);
    assert.doesNotMatch(limits.stdout, /codex\s+work/);
    await ok([
      'accounts',
      'update',
      'codex/work',
      '--label',
      'office',
      '--weight',
      '3',
    ]);
    await ok(['accounts', 'enable', 'codex/office']);
    const shared = await ok(['accounts', 'ls', '--provider', 'codex']);
    assert.match(shared.stdout, /SHARE/);
    assert.match(shared.stdout, /office .* 3 +100\.0%/);
    assert.match(shared.stdout, /64% \(in 3h\)/);
    const restored = await ok(['usage', 'limits']);
    assert.match(restored.stdout, /codex\s+office\s+week\s+64\.4%/);
    const kept = await json([
      'accounts',
      'update',
      'codex/office',
      '--weight',
      '0',
    ]);
    assert.equal(kept.weight, 0);
    const reserved = await ok(['accounts', 'ls', '--provider', 'codex']);
    assert.match(reserved.stdout, /office .* 0 +0\.0%/);
    await ok(['accounts', 'rm', 'codex/office', '--yes']);
    await ok(['accounts', 'rm', login.id, '--yes']);
  });
});

/** Run a command while another change of the overrides lands between its read
 * and its write.
 * @param {string[]} args - The command
 * @param {string} name - Its project
 * @returns {Promise<object>} The overrides afterwards */
const beside = async (args, name) => {
  const { projects } = d.services;
  const { update } = projects;
  let waiting = true;
  projects.update = async (id, patch, options) => {
    if (waiting) {
      waiting = false;
      await update(id, {
        providerOverrides: { gitPolicy: { retentionDays: 9 } },
      });
    }
    const project = await update(id, patch, options);
    return project;
  };
  try {
    const refused = await fails(args);
    assert.match(refused, /Project changed/);
  } finally {
    projects.update = update;
  }
  const after = await projects.get(name);
  return after.providerOverrides;
};

describe('project overrides sent back whole', () => {
  it('keeps a change made beside one of the Git policy or the merge queue', async () => {
    await ok(['projects', 'add', 'beside', '--git', 'git@github.com:o/b.git']);
    const set = '{"retentionDays":5}';
    const policy = ['projects', 'policy', '--set', set, 'beside'];
    const first = await beside(policy, 'beside');
    assert.deepEqual(first, { gitPolicy: { retentionDays: 9 } });
    await ok(['projects', 'set', 'beside', 'providerOverrides', '{}']);
    const queue = ['merge-queue', 'settings', '{"maxRetries":4}'];
    const second = await beside([...queue, '--project', 'beside'], 'beside');
    assert.deepEqual(second, { gitPolicy: { retentionDays: 9 } });
  });

  it('keeps a change made beside one of a sync option', async () => {
    await using folder = await tempDirectory('sync-');
    await ok(['projects', 'add', 'filed', '--path', folder.path]);

    await beside(['projects', 'set', 'filed', 'sync.exclude', 'a'], 'filed');
  });
});
