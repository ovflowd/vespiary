import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { LOCAL_PROVIDER_IDS } from '#config/constants.mjs';
import { LOCAL_RUNTIMES } from '#providers/local/runtimes.mjs';

import {
  availableProviders,
  hostsSuffix,
  PROVIDER_PLATFORMS,
  providerHosts,
  providerChips,
  providerOptions,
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
