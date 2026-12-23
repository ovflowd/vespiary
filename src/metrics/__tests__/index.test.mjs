import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { startTestDaemon } from '#test/daemon.mjs';

import { createMetricsModule } from '../index.mjs';
import { HOST } from './fixtures/host.mjs';

describe('metrics module', () => {
  it('serves /metrics to loopback and read tokens, and the overview to read roles', async () => {
    await using daemon = await startTestDaemon({
      modules: [
        createMetricsModule({
          collect: async () => HOST,
          orchestratorPid: async () => null,
        }),
      ],
    });
    const response = await daemon.httpFetch('/metrics');
    assert.equal(response.status, 200);
    assert.match(
      response.headers.get('content-type') ?? '',
      /^text\/plain; version=0\.0\.4/
    );
    const text = await response.text();
    assert.match(text, /^vespiary_info\{version="[^"]+",node="[^"]+"\} 1$/m);
    assert.match(text, /^vespiary_node_cpu_percent\{node="[^"]+"\} 12\.5$/m);
    assert.match(
      text,
      /^vespiary_node_load\{node="[^"]+",period="5m"\} 0\.25$/m
    );
    assert.match(text, /^vespiary_approvals_pending 0$/m);
    assert.match(
      text,
      /^vespiary_event_loop_delay_seconds\{node="[^"]+",quantile="1"\} [\d.]+$/m
    );
    const status = await daemon.adminFetch('/api/v1/status');
    /** @type {any} */
    const { eventLoop } = await status.json();
    assert.deepEqual(Object.keys(eventLoop), ['p50', 'p99', 'max']);

    const { token } = await daemon.services.tokens.create({
      label: 'prom',
      role: 'observer',
    });
    const withToken = await daemon.httpFetch('/metrics', { token });
    assert.equal(withToken.status, 200);
    const agent = await daemon.services.tokens.create({
      label: 'job',
      role: 'agent',
    });
    const local = await daemon.httpFetch('/metrics', { token: agent.token });
    assert.equal(
      local.status,
      200,
      'an agent on this host reads loopback metrics with or without its token'
    );
    const badToken = await daemon.httpFetch('/metrics', { token: 'vsp_nope' });
    assert.equal(badToken.status, 401);
    const proxied = await daemon.httpFetch('/metrics', {
      headers: { 'x-forwarded-for': '203.0.113.9' },
    });
    assert.equal(
      proxied.status,
      401,
      'a reverse proxy on loopback relays requests from anywhere'
    );

    const overview = await daemon.adminFetch('/api/v1/metrics/overview');
    assert.equal(overview.status, 200);
    /** @type {any} */
    const body = await overview.json();
    assert.equal(body.host.cpu.pct, 12.5);
    assert.deepEqual(body.processes.jobs, []);
    assert.ok(Array.isArray(body.usage.day));
  });

  it('asks for a token on loopback too once the instance has a public address', async () => {
    await using daemon = await startTestDaemon({
      modules: [
        createMetricsModule({
          collect: async () => HOST,
          orchestratorPid: async () => null,
        }),
      ],
    });
    const { settings, tokens } = daemon.services;
    /**
     * The status `/metrics` answers this host with.
     *
     * @param {string} [token] - A read token
     * @returns {Promise<number>} The status
     */
    const scrape = async token => {
      const response = await daemon.httpFetch('/metrics', { token });
      await response.body?.cancel();

      return response.status;
    };
    /** @type {['instance' | 'dashboard', Record<string, unknown>, number][]} */
    const cases = [
      ['dashboard', { origins: ['http://localhost:7700'] }, 200],
      ['dashboard', { origins: ['https://hive.example'] }, 401],
      ['dashboard', { origins: [] }, 200],
      ['instance', { publicUrl: 'http://127.0.0.1:7700' }, 200],
      ['instance', { publicUrl: 'https://hive.example/base' }, 401],
    ];

    for (const [section, patch, status] of cases) {
      await settings.update(section, patch);
      const answer = await scrape();
      assert.equal(answer, status, JSON.stringify(patch));
    }

    const { token } = await tokens.create({ label: 'prom', role: 'observer' });
    const withToken = await scrape(token);
    assert.equal(withToken, 200);
    const overSocket = await daemon.adminFetch('/metrics');
    assert.equal(overSocket.status, 200);
  });
});
