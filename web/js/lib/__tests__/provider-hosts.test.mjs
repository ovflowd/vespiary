import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { LOCAL_PROVIDER_IDS } from '#config/constants.mjs';
import { createProvidersModule } from '#providers/index.mjs';
import { LOCAL_RUNTIMES } from '#providers/local/runtimes.mjs';
import { startTestDaemon } from '#test/daemon.mjs';

import {
  availableProviders,
  hostsSuffix,
  jobRole,
  PROVIDER_PLATFORMS,
  providerHosts,
  providerChips,
  providerOptions,
  providerQuery,
  providerShown,
} from '../provider-hosts.mjs';

const LINUX = [
  { name: 'node-1', platform: 'linux' },
  { name: 'node-2', platform: 'linux' },
];
const WITH_MAC = [...LINUX, { name: 'node-4', platform: 'darwin' }];

describe('providerHosts', () => {
  it('names the platforms each local runtime runs on, as the server does', () => {
    for (const id of LOCAL_PROVIDER_IDS) {
      const platforms = LOCAL_RUNTIMES[id].platforms;
      assert.deepEqual(
        PROVIDER_PLATFORMS[id],
        platforms
          ? [...new Set(platforms.map(each => each.split('-')[0]))]
          : undefined
      );
    }
  });

  it('hides MLX when no node runs macOS', () => {
    assert.deepEqual(providerHosts('mlx', LINUX), []);
    assert.equal(providerShown('mlx', LINUX), false);
    assert.equal(
      availableProviders(LINUX).some(provider => provider.id === 'mlx'),
      false
    );
  });

  it('names the Mac that runs MLX in a Linux cluster', () => {
    assert.deepEqual(providerHosts('mlx', WITH_MAC), ['node-4']);
    assert.equal(hostsSuffix('mlx', WITH_MAC), ' on node-4');
    assert.deepEqual(
      providerOptions(WITH_MAC).find(option => option.value === 'mlx'),
      { value: 'mlx', label: 'MLX (local) on node-4' }
    );
  });

  it('shows MLX plainly when every node can run it', () => {
    const macs = [{ name: 'studio', platform: 'darwin' }];
    assert.equal(providerHosts('mlx', macs), null);
    assert.equal(hostsSuffix('mlx', macs), '');
  });

  it('offers everything while the nodes are unknown', () => {
    assert.equal(providerShown('mlx', null), true);
    assert.equal(providerHosts('mlx', null), null);
  });

  it('does not hold back a node that reports no platform', () => {
    assert.equal(
      providerShown('mlx', [...LINUX, { name: 'old', platform: null }]),
      true
    );
  });

  it('counts only the nodes that run agent jobs', () => {
    const files = { name: 'mac', platform: 'darwin', capabilities: ['files'] };
    assert.equal(providerShown('mlx', [...LINUX, files]), false);
    const runs = { ...files, capabilities: ['agents', 'files'] };
    assert.deepEqual(providerHosts('mlx', [...LINUX, runs]), ['mac']);
  });

  it('offers everything when no node reports running agent jobs', () => {
    const files = LINUX.map(node => ({ ...node, capabilities: ['files'] }));
    assert.equal(providerHosts('mlx', files), null);
  });

  it('leaves Ollama and the CLIs on every platform', () => {
    for (const id of ['ollama', 'claude', 'codex']) {
      assert.equal(providerHosts(id, LINUX), null);
    }
  });

  it('keeps the provider already picked, even where no node runs it', () => {
    assert.ok(availableProviders(LINUX, 'mlx').some(item => item.id === 'mlx'));
  });
});

describe('provider chips', () => {
  const nodes = [
    { ...LINUX[0], id: 'linux', labels: [] },
    { name: 'Mac', id: 'mac', platform: 'darwin', labels: ['gpu'] },
  ];
  const status = {
    node: { id: 'linux' },
    providers: [
      { id: 'claude', enabled: false },
      { id: 'codex', roles: { orchestrator: 'Requires headless mode' } },
      { id: 'mlx' },
      {
        id: 'ollama',
        detected: { installed: false, detail: 'Install Ollama' },
      },
    ],
  };

  it('separates executor restrictions from defaults a model choice can fix', async () => {
    await using daemon = await startTestDaemon({
      modules: [createProvidersModule()],
    });
    await daemon.services.settings.update('providers', {
      perplexity: { enabled: true },
    });
    const response = await daemon.adminFetch('/api/v1/providers');
    const data = await response.json();
    const responseStatus = {
      node: { id: 'linux' },
      providers: data.providers.map((/** @type {any} */ item) => ({
        ...item,
        detected: { installed: item.id !== 'mlx' },
      })),
    };
    for (const [provider, node, job, needsModel] of /** @type {const} */ ([
      ['mlx', 'mac', { mode: 'rw' }, true],
      ['ollama', 'linux', { mode: 'rw' }, true],
      ['perplexity', 'linux', { mode: 'rw' }, true],
      ['perplexity', 'linux', { mode: 'ro', kind: 'review' }, true],
      ['perplexity', 'linux', { mode: 'ro', kind: 'agent' }, false],
    ])) {
      const chips = providerChips(responseStatus, nodes, {
        provider,
        node,
        role: jobRole(job),
        lenient: true,
      });
      const chip = chips.find(item => item.id === provider);
      assert.ok(chip);
      assert.ok(!chip.reason, chip.reason ?? provider);
      assert.equal(chip.needsModel, needsModel, provider);
    }
    const orchestrator = providerChips(responseStatus, nodes, {
      provider: 'claude',
      role: 'orchestrator',
    });
    for (const id of ['mlx', 'ollama', 'perplexity']) {
      const chip = orchestrator.find(item => item.id === id);
      assert.ok(chip?.reason, id);
      assert.equal(chip?.needsModel, false, id);
    }
  });

  it('matches enqueue validation for inherited project and node models', async () => {
    await using daemon = await startTestDaemon({
      modules: [createProvidersModule()],
    });
    const { projects, settings, queue } = daemon.services;
    await settings.update('providers', { perplexity: { enabled: true } });
    const provider = 'perplexity';
    const model = 'anthropic/claude-sonnet-5';
    await settings.update('swarm', {
      nodeModels: [{ nodeId: 'linux', provider, model }],
    });
    for (const [project, override, node, accepted] of /** @type {const} */ ([
      ['object', { model }, '', true],
      ['legacy', model, '', true],
      ['pinned', null, 'linux', true],
      ['unpinned', null, '', false],
      ['other', null, 'other', false],
      ['precedence', 'sonar-pro', 'linux', false],
    ])) {
      await projects.create({
        name: project,
        sourceKind: 'path',
        source: daemon.home,
        providerOverrides: { [provider]: override },
      });
      const response = await daemon.adminFetch(
        `/api/v1/providers?${providerQuery(project, node)}`
      );
      const scopedStatus = await response.json();
      const chip = providerChips(scopedStatus, null, {
        provider,
        node,
        role: 'swarm',
        lenient: true,
      }).find(item => item.id === provider);
      assert.equal(chip?.needsModel, !accepted, project);
      const job = queue.enqueue(
        {
          project,
          provider,
          title: project,
          prompt: 'p',
          mode: 'rw',
          nodeAffinity: node || undefined,
        },
        { by: 'cli' }
      );
      if (accepted) {
        const queued = await job;
        assert.equal(queued.model, model);
      } else {
        await assert.rejects(job, /cannot call tools/);
      }
    }
  });

  it('limits choices to enabled providers and explains affinity restrictions', () => {
    const chips = providerChips(status, nodes, {
      provider: 'codex',
      node: 'linux',
    });
    assert.deepEqual(
      chips.map(chip => chip.id),
      ['codex', 'mlx', 'ollama']
    );
    assert.ok(!chips[0].reason);
    assert.match(chips[1].reason ?? '', /cannot run/);
    assert.equal(chips[2].reason, 'Install Ollama');
  });

  it('preserves a disabled selection and respects the selected role', () => {
    const chips = providerChips(status, nodes, {
      provider: 'claude',
      role: 'orchestrator',
    });
    assert.ok(chips[0].reason);
    assert.equal(chips[1].reason, 'Requires headless mode');
  });

  it('restricts jobs to hosts with the project labels', () => {
    const chips = providerChips(status, nodes, {
      provider: 'mlx',
      labels: ['gpu'],
    });
    assert.ok(chips[0].reason);
    assert.ok(!chips[1].reason);
  });

  it('does not apply local installation status to another node', () => {
    const chips = providerChips(status, nodes, {
      provider: 'mlx',
      node: 'mac',
    });
    assert.ok(chips[0].reason);
    assert.ok(!chips[1].reason);
    assert.ok(!chips[2].reason);
  });
});
