import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { CopyCommand } from '../buttons.mjs';
import { installCommands, InstalledBadge, LoginBadge } from '../providers.mjs';
import { Badge } from '../ui.mjs';

/**
 * Every text child of a rendered tree, in order, trimmed and without blanks.
 *
 * @param {any} node - A node of the html tag's output
 * @returns {string[]} The text pieces
 */
const texts = node => {
  if (node === null || node === undefined || typeof node === 'boolean') {
    return [];
  }

  if (Array.isArray(node)) {
    return node.flatMap(texts);
  }

  if (typeof node !== 'object') {
    const text = String(node).trim();

    return text ? [text] : [];
  }

  return [node.props?.children].flat().flatMap(texts);
};

/**
 * Every `detail` prop of a rendered tree, in order: the badges' tooltips.
 *
 * @param {any} node - A node of the html tag's output
 * @returns {string[]} The details
 */
const details = node => {
  if (Array.isArray(node)) {
    return node.flatMap(details);
  }

  if (!node || typeof node !== 'object') {
    return [];
  }

  return [
    ...(typeof node.props?.detail === 'string' ? [node.props.detail] : []),
    ...[node.props?.children].flat().flatMap(details),
  ];
};

/**
 * The text a provider's login cell shows, and its tooltip after a slash.
 *
 * @param {any} provider - An entry of GET /providers
 * @returns {string} The text, its pieces joined by spaces
 */
const loginCell = provider => {
  const cell = LoginBadge({ provider });

  return [texts(cell).join(' '), ...details(cell)].join(' / ');
};

describe('LoginBadge', () => {
  it('names the account a login comes from in its tooltip', () => {
    assert.deepEqual(
      loginCell({
        enabled: true,
        detected: { authenticated: true },
        login: { via: 'account', account: { id: 'acc_1', label: 'work' } },
      }),
      'yes / Through the account work'
    );
    assert.deepEqual(
      loginCell({
        enabled: true,
        detected: { authenticated: true },
        login: { via: 'default', account: null },
      }),
      'yes'
    );
  });

  it('says why a missing login is fine: the node or the provider', () => {
    const loggedOut = { detected: { authenticated: false } };
    assert.match(
      loginCell({ ...loggedOut, enabled: true, login: { needed: false } }),
      /^not needed \/ Not logged in\. This node runs none of its jobs/
    );
    assert.deepEqual(
      loginCell({ ...loggedOut, enabled: false, login: { needed: false } }),
      'disabled / Not logged in. The provider is disabled.'
    );
    assert.deepEqual(
      loginCell({ ...loggedOut, enabled: true, login: { needed: true } }),
      'no'
    );
  });
});

/**
 * A local runtime's entry of GET /providers, not installed as a provider.
 *
 * @param {boolean} installed - Whether the runtime itself is installed
 * @returns {any} The entry
 */
const runtime = installed => ({
  id: 'ollama',
  detected: { installed: false, local: { supported: true, installed } },
});

describe('installCommands', () => {
  it('installs a missing CLI that Vespiary can install, and nothing else', () => {
    assert.deepEqual(
      installCommands({ id: 'codex', detected: { installed: false } }),
      ['vespiary install agents codex']
    );
    assert.deepEqual(
      installCommands({ id: 'codex', detected: { installed: true } }),
      []
    );
    assert.deepEqual(
      installCommands({ id: 'gemini', detected: { installed: false } }),
      []
    );
  });

  it('installs a local runtime and OpenCode, whichever is missing', () => {
    assert.deepEqual(installCommands(runtime(false)), [
      'vespiary install runtime ollama',
    ]);
    assert.deepEqual(installCommands(runtime(false), true), [
      'vespiary install runtime ollama',
      'vespiary install agents opencode',
    ]);
    assert.deepEqual(installCommands(runtime(true)), [
      'vespiary install agents opencode',
    ]);
  });

  it('offers nothing on a platform the runtime does not run on', () => {
    assert.deepEqual(
      installCommands({
        id: 'mlx',
        detected: {
          installed: false,
          local: { supported: false, installed: false },
        },
      }),
      []
    );
  });
});

/**
 * A rendered tree's nodes, the root first.
 *
 * @param {any} node - A node of the html tag's output
 * @returns {any[]} The node and every node below it
 */
const descendants = node => {
  if (Array.isArray(node)) {
    return node.flatMap(descendants);
  }

  if (!node || typeof node !== 'object') {
    return [];
  }

  return [node, ...[node.props?.children].flat().flatMap(descendants)];
};

/**
 * What a provider's installed cell shows: its badge's label, tone and
 * tooltip, and the command its copy button copies.
 *
 * @param {any} provider - An entry of GET /providers
 * @param {boolean} [opencodeMissing] - Whether OpenCode is missing here
 * @returns {{ label: string, tone: string, detail?: string, command?: string }}
 * The cell
 */
const installedCell = (provider, opencodeMissing) => {
  const nodes = descendants(InstalledBadge({ provider, opencodeMissing }));
  const badge = nodes.find(node => node.type === Badge);
  const copy = nodes.find(node => node.type === CopyCommand);

  return {
    label: texts(badge).join(' '),
    tone: badge.props.tone ?? 'neutral',
    ...(badge.props.detail ? { detail: badge.props.detail } : {}),
    ...(copy ? { command: copy.props.command } : {}),
  };
};

describe('InstalledBadge', () => {
  it('shows the version, and a plain badge when there is nothing to add', () => {
    assert.deepEqual(
      installedCell({
        id: 'claude',
        detected: { installed: true, version: '2.1.0' },
      }),
      { label: '2.1.0', tone: 'ok' }
    );
  });

  it('warns when a local runtime lacks its model', () => {
    assert.deepEqual(
      installedCell({
        id: 'ollama',
        detected: {
          installed: true,
          detail: 'qwen3 is not pulled',
          local: { supported: true, installed: true, modelPulled: false },
        },
      }),
      { label: 'yes', tone: 'warn', detail: 'qwen3 is not pulled' }
    );
  });

  it('offers the install command for what is missing', () => {
    assert.deepEqual(
      installedCell({ id: 'codex', detected: { installed: false } }),
      {
        label: 'not found',
        tone: 'warn',
        command: 'vespiary install agents codex',
      }
    );
    assert.deepEqual(installedCell(runtime(false), true), {
      label: 'not found',
      tone: 'warn',
      command:
        'vespiary install runtime ollama && vespiary install agents opencode',
    });
    assert.deepEqual(installedCell(runtime(true)), {
      label: 'needs OpenCode',
      tone: 'warn',
      command: 'vespiary install agents opencode',
    });
  });

  it('offers no command when nothing here installs it', () => {
    assert.deepEqual(
      installedCell({ id: 'gemini', detected: { installed: false } }),
      { label: 'not found', tone: 'warn' }
    );
    assert.deepEqual(
      installedCell({
        id: 'mlx',
        detected: {
          installed: false,
          detail: 'MLX runs only on darwin-arm64',
          local: { supported: false, installed: false },
        },
      }),
      {
        label: 'unsupported',
        tone: 'neutral',
        detail: 'MLX runs only on darwin-arm64',
      }
    );
  });
});
