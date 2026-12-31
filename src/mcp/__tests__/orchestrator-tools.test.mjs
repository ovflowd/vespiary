import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { call, connect, ok, resourceText } from '#test/mcp-client.mjs';

import { picked, setupMcp } from './mcp-helpers.mjs';

/** @import { TestDaemon } from '#test/types.d.ts' */
/** @import { Client } from '@modelcontextprotocol/sdk/client/index.js' */

describe('MCP server', () => {
  /** @type {TestDaemon} */
  let d;
  const { clients } = setupMcp(daemon => {
    d = daemon;
  });

  it('publishes the board as a tool result and as a resource', async () => {
    await ok(clients.orchestrator, 'set_status', {
      text: '## Now\n- reviewing feature/x',
    });
    const board = await ok(clients.observer, 'get_status');
    assert.match(board.text, /reviewing feature\/x/);
    assert.equal(board.data.updatedBy, 'token:orchestrator');

    const resources = await clients.observer.listResources();
    assert.deepEqual(
      resources.resources.map(resource => resource.uri).toSorted(),
      [
        'vespiary://board',
        'vespiary://nodes',
        'vespiary://queue',
        'vespiary://status',
      ]
    );
    const orchestratorResources = await clients.orchestrator.listResources();
    assert.deepEqual(
      orchestratorResources.resources.map(resource => resource.uri).toSorted(),
      ['vespiary://board', 'vespiary://queue'],
      "the orchestrator's resources stay as they were"
    );
    const read = await clients.observer.readResource({
      uri: 'vespiary://board',
    });
    assert.match(resourceText(read), /reviewing feature/);
    const queue = await clients.observer.readResource({
      uri: 'vespiary://queue',
    });
    assert.deepEqual(JSON.parse(resourceText(queue)), { jobs: [] });
    const agentResources = await clients.agent.listResources();
    assert.deepEqual(
      agentResources.resources.map(resource => resource.uri),
      ['vespiary://board']
    );
  });

  it("reports the orchestrator's provider and model in the live status as GET /status does", async () => {
    await d.services.eventsLog.append('orchestrator.state', {
      subject: { kind: 'orchestrator', id: 'n1' },
      data: {
        state: 'idle',
        previous: 'working',
        provider: 'claude',
        model: 'claude-opus-5',
        mode: 'headless',
      },
    });
    const live = await ok(clients.observer, 'get_live_status', {
      format: 'json',
    });
    const response = await d.adminFetch('/api/v1/status');
    const status = await response.json();
    const expected = {
      state: 'idle',
      provider: 'claude',
      model: 'claude-opus-5',
      mode: 'headless',
    };
    assert.deepEqual(picked(live.data.orchestrator), expected);
    assert.deepEqual(picked(status.orchestrator), expected);
    assert.equal(live.data.orchestrator.usageLimited, null);
    assert.equal(status.orchestrator.usageLimited, null);
  });

  it('reports a usage-limit pause in the live status and GET /status', async () => {
    const limited = {
      text: "You've hit your weekly limit · resets Jan 3, 12am (UTC)",
      resetsAt: Date.UTC(2026, 0, 3),
      since: Date.UTC(2026, 0, 1),
    };
    await d.services.kv.set('orchestrator', 'usageLimited', limited);
    const live = await ok(clients.observer, 'get_live_status', {
      format: 'json',
    });
    const text = await ok(clients.observer, 'get_live_status', {});
    const response = await d.adminFetch('/api/v1/status');
    const status = await response.json();
    await d.services.kv.delete('orchestrator', 'usageLimited');
    assert.deepEqual(live.data.orchestrator.usageLimited, limited);
    assert.deepEqual(status.orchestrator.usageLimited, limited);
    assert.match(
      text.text,
      /Paused on its usage limit since 2026-01-01T00:00:00.000Z; resets 2026-01-03 00:00 UTC/
    );
  });

  it("reports the orchestrator account's usage windows, and none for a state event that names no account", async () => {
    const data = {
      state: 'idle',
      previous: 'working',
      provider: 'claude',
      model: null,
      mode: 'headless',
    };
    const now = d.daemon.ctx.clock.now();
    await d.services.usageWindows.record({
      provider: 'claude',
      accountId: null,
      windows: [
        {
          kind: 'session',
          usedPercent: 23,
          resetsAt: now + 3_600_000,
          windowMinutes: 300,
          observedAt: now,
        },
      ],
    });
    await d.services.eventsLog.append('orchestrator.state', {
      subject: { kind: 'orchestrator', id: 'n1' },
      data,
    });
    const unnamed = await ok(clients.observer, 'get_live_status', {
      format: 'json',
    });
    assert.deepEqual(unnamed.data.orchestrator.usageWindows, []);

    await d.services.eventsLog.append('orchestrator.state', {
      subject: { kind: 'orchestrator', id: 'n1' },
      data: { ...data, accountId: null },
    });
    const live = await ok(clients.observer, 'get_live_status', {
      format: 'json',
    });
    const text = await ok(clients.observer, 'get_live_status', {});
    const response = await d.adminFetch('/api/v1/status');
    const status = await response.json();
    assert.equal(live.data.orchestrator.usageWindows[0]?.usedPercent, 23);
    assert.equal(status.orchestrator.usageWindows[0]?.usedPercent, 23);
    assert.match(text.text, /Orchestrator account usage windows: session 23%/);
  });

  it('shows each orchestrator its own requests, guards replies and shares claims and the board', async () => {
    /** @type {Record<string, Client>} */
    const peers = {};
    for (const [id, scope] of [
      ['main', 'orchestrator'],
      ['second', 'orchestrator:second'],
    ]) {
      const created = await d.services.tokens.create({
        label: scope,
        role: 'orchestrator',
        scope,
      });
      peers[id] = await connect(d.url, created.token);
    }
    const main = /** @type {Client} */ (peers.main);
    const second = /** @type {Client} */ (peers.second);
    try {
      const mine = await d.services.requests.post({
        text: 'for main',
        source: 'mcp',
        fromLabel: 'worker',
      });
      const theirs = await d.services.requests.post({
        text: 'for second',
        source: 'mcp',
        fromLabel: 'worker',
      });
      await d.services.leases.acquire(
        `orchestrator.claim:request:${mine.id}`,
        'main',
        60_000
      );
      await d.services.leases.acquire(
        `orchestrator.claim:request:${theirs.id}`,
        'second',
        60_000
      );

      const history = await ok(main, 'list_requests', {
        open_only: false,
        limit: 1,
      });
      assert.equal(history.data.requests[0]?.id, mine.id);
      const listed = await ok(main, 'list_requests');
      const ids = new Set(
        listed.data.requests.map((/** @type {any} */ r) => r.id)
      );
      assert.ok(ids.has(mine.id));
      assert.ok(!ids.has(theirs.id));
      const all = await ok(main, 'list_requests', { all: true });
      assert.match(all.text, /handled by second/);
      const refused = await call(main, 'reply', {
        id: theirs.id,
        text: 'mine',
      });
      assert.equal(refused.isError, true);
      assert.match(refused.text, /handled by orchestrator second/);
      const blockedDecision = await call(main, 'decision_request', {
        title: 'Claimed request',
        context: 'Choose a response.',
        work_ref: theirs.id,
        options: [
          { label: 'Proceed', consequence: 'Continue.' },
          { label: 'Defer', consequence: 'Keep waiting.' },
        ],
      });
      assert.equal(blockedDecision.isError, true);
      assert.match(blockedDecision.text, /handled by orchestrator second/);
      await ok(second, 'reply', { id: theirs.id, text: 'done', close: true });
      await ok(main, 'reply', { id: mine.id, text: 'done', close: true });

      await ok(main, 'claim_work', { key: 'demo/docs' });
      const taken = await call(second, 'claim_work', { key: 'demo/docs' });
      assert.equal(taken.isError, true);
      assert.match(taken.text, /claimed by orchestrator main/);
      const claims = await ok(second, 'list_claims');
      assert.deepEqual(
        claims.data.claims.map((/** @type {any} */ c) => [c.key, c.holder]),
        [['demo/docs', 'main']]
      );
      const notTheirs = await call(second, 'release_work', {
        key: 'demo/docs',
      });
      assert.equal(notTheirs.isError, true);
      await ok(main, 'release_work', { key: 'demo/docs' });
      await ok(second, 'claim_work', { key: 'demo/docs', ttl_min: 5 });
      await ok(second, 'release_work', { key: 'demo/docs' });

      // The claim runs out and second takes it between main's read and its
      // release: main must not release second's claim.
      await ok(main, 'claim_work', { key: 'demo/raced' });
      const { leases } = d.services;
      const read = leases.get;
      leases.get = async name => {
        const lease = await read(name);
        if (lease) {
          await leases.release(name, lease.holder, lease.epoch);
          await leases.acquire(name, 'second', 60_000);
        }

        return lease;
      };
      try {
        const raced = await call(main, 'release_work', { key: 'demo/raced' });
        assert.equal(raced.isError, true);
        assert.match(raced.text, /not claimed by main any more/);
      } finally {
        leases.get = read;
      }
      const held = await ok(second, 'list_claims');
      assert.deepEqual(
        held.data.claims.map((/** @type {any} */ c) => [c.key, c.holder]),
        [['demo/raced', 'second']],
        "second's claim stands"
      );
      await ok(second, 'release_work', { key: 'demo/raced' });

      const agentClaim = await call(clients.agent, 'claim_work', {
        key: 'demo/x',
      });
      assert.equal(agentClaim.isError, true);

      await ok(main, 'set_status', { text: 'main board' });
      await ok(second, 'set_status', { text: 'second board' });
      const board = await d.services.board.get();
      assert.match(board.text, /## Orchestrator `main`\n\nmain board/);
      assert.match(board.text, /## Orchestrator `second`\n\nsecond board/);
    } finally {
      await main.close();
      await second.close();
    }
  });
});
