import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { waitUntil } from '#test/wait.mjs';

import { cli } from './fixtures/cli.mjs';
import { d, env, fails, json, ok } from './fixtures/command-daemon.mjs';

describe('tokens, secrets, nodes, auth, usage and audit', () => {
  it('creates, lists and revokes tokens', async () => {
    await d.services.people.create({ name: 'Tess', roles: ['approver'] });
    const created = await ok([
      'tokens',
      'create',
      '--for',
      'tess',
      '--allow',
      'approve,queue',
      '--label',
      'ci',
      '--ttl',
      '30d',
    ]);
    const token = created.stdout.trim();
    assert.match(token, /^vsp_/);
    assert.match(created.stderr, /acts as Tess, ends in 30d.*not shown again/);
    const list = await json(['tokens', 'ls']);
    const ci = list.tokens.find((/** @type {any} */ t) => t.label === 'ci');
    assert.equal(ci?.person.name, 'Tess');
    assert.deepEqual(ci?.permissions, ['approve', 'queue']);
    assert.doesNotMatch(JSON.stringify(list), new RegExp(token));
    const made = await fails(['tokens', 'create', '--role', 'observer']);
    assert.match(made, /role must be one of node/);
    await ok(['tokens', 'create', '--role', 'node', '--label', 'graphs']);
    const kept = await ok([
      'tokens',
      'create',
      '--for',
      'tess',
      '--allow',
      'none',
      '--ttl',
      'never',
    ]);
    assert.match(kept.stderr, /never ends/);
    const table = await ok(['tokens', 'ls']);
    assert.match(table.stdout, /label +whose +may +scope/i);
    assert.match(table.stdout, / ci +Tess +approve,queue /);
    assert.match(table.stdout, / Tess +only read /);
    assert.match(table.stdout, / graphs +- +role node /);
    await ok(['tokens', 'revoke', ci.id]);
    const badRole = await fails(['tokens', 'create', '--role', 'god']);
    assert.match(badRole, /role/);
    const badWord = await fails(['tokens', 'create', '--allow', 'fly']);
    assert.match(badWord, /permission must be one of ask, request/);
    const both = await fails([
      'tokens',
      'create',
      '--allow',
      'none',
      '--role',
      'node',
    ]);
    const neither = await fails(['tokens', 'create', '--label', 'x']);

    for (const text of [both, neither]) {
      assert.match(
        text,
        /say what it may do with --access <switches> or --allow/
      );
      assert.match(text, /--role node, for a machine/);
    }

    for (const mixed of [
      ['--role', 'node', '--for', 'tess'],
      ['--allow', 'none', '--for', 'tess', '--scope', 'job:j_1'],
    ]) {
      const text = await fails(['tokens', 'create', ...mixed]);
      assert.match(text, /a person is for permissions, and a scope for a role/);
    }
    const posing = await fails([
      'tokens',
      'create',
      '--role',
      'node',
      '--scope',
      'oauth:oc_1',
    ]);
    assert.match(posing, /only for MCP clients that sign in/);
  });

  it('stores and rotates secrets from stdin', async () => {
    const created = await json(['secrets', 'add', '-', '--label', 'webhook'], {
      stdin: 'hunter2\n',
    });
    assert.match(created.ref, /^secret:/);
    const list = await ok(['secrets', 'ls', '--json']);
    assert.doesNotMatch(list.stdout, /hunter2/);
    await ok(['secrets', 'rotate', created.id, '-'], { stdin: 'hunter3\n' });
    await ok(['secrets', 'rm', created.id, '--yes']);
  });

  it('lists nodes with cluster health', async () => {
    const nodes = await json(['nodes', 'ls']);
    assert.ok(nodes.nodes.length >= 1);
    const [node] = nodes.nodes;
    assert.equal(
      typeof node.running,
      'number',
      'each node counts the jobs it holds'
    );
    // No cluster.capacity: swarm.maxConcurrentJobs, whatever it is now.
    const { limit, source, settings } = node.jobCapacity;
    assert.equal(source, 'settings');
    assert.equal(limit, settings);
    const table = await ok(['nodes', 'ls']);
    assert.match(
      table.stdout,
      new RegExp(` ${limit} \\(swarm\\.maxConcurrentJobs\\) `)
    );
    const shown = await json(['nodes', 'show', node.id]);
    assert.equal(shown.id, node.id);
    await ok(['nodes', 'drain', node.id]);
    await ok(['nodes', 'undrain', node.id]);
  });

  it('marks a node that runs another build', async () => {
    const { nodes } = d.services;
    await nodes.register({
      id: 'n_drifted',
      name: 'drifted',
      role: 'satellite',
      version: '1.2.3',
    });
    await nodes.heartbeat('n_drifted', { stats: { build: '0123456789ab' } });

    const table = await ok(['nodes', 'ls']);
    assert.match(table.stdout, / 1\.2\.3 \(other build\) /);
    assert.equal(table.stdout.match(/other build/g)?.length, 1);
    await nodes.remove('n_drifted', { by: 'test' });
  });

  it('says that removing a satellite ends its token', async () => {
    const { nodes, tokens } = d.services;
    await nodes.register({
      id: 'n_retired',
      name: 'retired',
      role: 'satellite',
      version: '1',
    });
    const { token } = await tokens.create({
      label: 'retired',
      role: 'node',
      scope: 'node:n_retired',
    });

    const asked = await fails(['nodes', 'rm', 'n_retired']);
    assert.match(asked, /token ends with it/);
    const kept = await tokens.verify(token);
    assert.ok(kept, 'nothing is removed before it is confirmed');

    const removed = await ok(['nodes', 'rm', 'n_retired', '--yes']);
    assert.match(removed.stdout, /sign-ins on that machine stay there/);
    const ended = await tokens.verify(token);
    assert.equal(ended, null);
  });

  it('manages dashboard access', async () => {
    const code = await json(['setup-code']);
    assert.equal(code.completed, false);
    assert.match(code.code, /^\w{4}-\w{4}$/);
    const passkeys = await json(['auth', 'passkeys']);
    assert.deepEqual(passkeys.passkeys, []);
    const noPerson = await fails(['auth', 'invite', '--label', 'phone']);
    assert.match(noPerson, /--person/);
    const unknown = await fails(['people', 'invite', 'Zed']);
    assert.match(unknown, /person Zed not found/);
    const invite = await json([
      'people',
      'invite',
      'Zed',
      '--role',
      'approver',
      '--label',
      'phone',
      '--ttl',
      '2h',
    ]);
    assert.equal(invite.label, 'phone');
    assert.equal(invite.created, true);
    assert.equal(invite.person.name, 'Zed');
    assert.match(invite.url, /#\/invite\//);
    const zed = await json(['people', 'show', 'Zed']);
    assert.deepEqual(zed.roles, ['approver']);
    const text = await ok(['auth', 'invite', '--person', 'zed']);
    assert.match(text.stdout, /#\/invite\//);
    assert.match(
      text.stdout,
      /adds a passkey for Zed, who may do on the dashboard what their roles allow/
    );
    const badRole = await fails(['people', 'invite', 'Yan', '--role', 'boss']);
    assert.match(badRole, /role/);
    const access = await json(['people', 'passkeys', 'Zed']);
    assert.deepEqual(access.passkeys, []);
    assert.equal(access.invites.length, 2);
    assert.equal(access.invites[0].person.name, 'Zed');
    const shown = await ok(['people', 'passkeys', 'Zed']);
    assert.match(shown.stdout, /Zed has no passkey/);
    const invites = await json(['auth', 'invites']);
    assert.equal(invites.invites.length, 2);
    const listed = await ok(['auth', 'invites']);
    assert.match(listed.stdout, /PERSON/);
    for (const open of invites.invites) {
      const withdrawn = await json(['auth', 'uninvite', open.idHash]);
      assert.equal(withdrawn.revoked, true);
    }
    const remaining = await json(['auth', 'invites']);
    assert.deepEqual(remaining.invites, []);
    const sessions = await json(['auth', 'sessions']);
    assert.deepEqual(sessions.sessions, []);
    const revoked = await json(['auth', 'logout-all', '--yes']);
    assert.equal(revoked.revoked, 0);
  });

  it('renames passkeys, moves them between people and removes them with their person', async () => {
    const zed = await d.services.people.get('Zed');
    const yan = await d.services.people.create({ name: 'Yan' });
    await d.services.webSessions.addCredential({
      id: 'cli-key',
      userLabel: 'key',
      personId: zed.id,
      publicKey: new Uint8Array([1]),
    });
    const renamed = await json(['auth', 'rename', 'cli-key', 'yubikey']);
    assert.equal(renamed.label, 'yubikey');
    const moved = await ok(['auth', 'move', 'cli-key', 'Yan']);
    assert.match(moved.stdout, /passkey yubikey is Yan's now/);
    const own = await json(['people', 'passkeys', 'Yan']);
    assert.deepEqual(
      own.passkeys.map((/** @type {any} */ passkey) => passkey.label),
      ['yubikey']
    );
    const all = await ok(['auth', 'passkeys']);
    assert.match(all.stdout, /yubikey\s+Yan/);
    const missing = await fails(['auth', 'move', 'cli-key', 'Nobody']);
    assert.match(missing, /not found/);
    await ok(['people', 'rm', 'Yan', '--yes']);
    const gone = await d.services.webSessions.getCredential('cli-key');
    assert.equal(gone, null);
    assert.equal(yan.name, 'Yan');
  });

  it('prints usage and the audit log', async () => {
    const usage = await json(['usage', '--by', 'provider', '--since', '7d']);
    assert.ok(Array.isArray(usage.rows));
    const none = await ok([
      'usage',
      '--since',
      '2001-01-01',
      '--until',
      '2001-01-02',
    ]);
    assert.equal(none.stdout.trim(), 'no usage recorded');
    const limits = await json(['usage', 'limits']);
    assert.ok(Array.isArray(limits.limits));
    const audit = await json(['audit', '--limit', '5']);
    assert.ok(audit.entries.length > 0 && audit.entries.length <= 5);
    const text = await ok(['audit', '--limit', '3']);
    assert.ok(text.stdout.length > 0);
  });

  it('prints the log, oldest first, and as JSON', async () => {
    const page = await json(['logs', '--level', 'debug', '--limit', '5']);
    assert.ok(page.entries.length > 0 && page.entries.length <= 5);
    assert.ok(page.entries.every((/** @type {any} */ entry) => entry.level));

    const text = await ok(['logs', '--category', 'admin', '--limit', '2']);
    assert.match(text.stdout, /NOTICE|WARNING/);
    assert.match(text.stdout, /admin/);

    const none = await ok(['logs', '--search', 'nothing-matches-this']);
    assert.equal(none.stdout.trim(), 'no log entries');

    const bad = await cli(['logs', '--level', 'loud'], { env });
    assert.notEqual(bad.code, 0);
  });

  it('follows new log entries until Ctrl-C', async () => {
    await d.services.eventsLog.append('alert', {
      data: { level: 'error', kind: 'test', text: 'before following' },
    });
    const bus = d.daemon.ctx.events;
    const listening = bus.listenerCount('*');
    let output = '';
    const pending = cli(
      ['logs', '--follow', '--json', '--category', 'alerts', '--limit', '1'],
      {
        env,
        onStdout(text) {
          output += text;
        },
      }
    );

    await waitUntil(() => bus.listenerCount('*') > listening);
    await d.services.eventsLog.append('job.queued', { data: {} });
    await d.services.eventsLog.append('alert', {
      data: { level: 'warn', kind: 'test', text: 'while following' },
    });
    try {
      await waitUntil(() => output.includes('while following'), {
        what: 'the live alert on stdout',
      });
    } finally {
      process.emit('SIGINT');
    }

    const result = await pending;
    const lines = result.stdout
      .trim()
      .split('\n')
      .map(line => JSON.parse(line));

    assert.deepEqual(
      lines.map(line => line.data.text),
      ['before following', 'while following']
    );
    for (const line of lines) {
      assert.deepEqual(Object.keys(line).toSorted(), [
        'actor',
        'at',
        'category',
        'data',
        'id',
        'level',
        'nodeId',
        'severity',
        'source',
        'sourceId',
        'subject',
        'type',
      ]);
      assert.match(line.id, /^e\d+$/);
    }

    const bounded = await cli(['logs', '--follow', '--until', '1h'], { env });
    assert.notEqual(bounded.code, 0);
    assert.match(bounded.stderr, /takes no --until or --before/);
  });
});
