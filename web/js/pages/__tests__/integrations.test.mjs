import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { describe, it } from 'node:test';

import { INTEGRATION_GROUPS } from '#integrations/constants.mjs';

import { stubWindow } from '../../__tests__/window.mjs';
import { authState } from '../../lib/session.mjs';
import {
  GROUP_TITLES,
  integrationPath,
  integrationView,
  SECTIONS,
  sectionOf,
  sectionPath,
  usersText,
} from '../integrations/sections.mjs';

// The router reads the location when it loads.
stubWindow('#/integrations');
const { describeIntegration, IntegrationItem, pairsHere } =
  await import('../integrations/card.mjs');
const { countByKind } = await import('../integrations/picker.mjs');

const { listings, actionFor } = await import('../integrations/catalog.mjs');
const { runnerCards } = await import('../integrations/installed-tools.mjs');
const { match } = await import('../../lib/router.mjs');
const { listing } = await import('../integrations/catalogue-detail.mjs');
const { markOf } = await import('../../components/verified-mark.mjs');

it('shows existing scope on another version without resubmitting it', () => {
  const skill = { name: 'guide', checksum: 'old' };
  const pin = {
    skill,
    hub: 'docs',
    global: true,
    projects: { A: false, B: true },
  };
  const items = listings({
    skills: { guide: pin },
    hubs: { docs: { items: [{ ...skill, checksum: 'new' }] } },
  });
  const replacement = items.find(row => row.checksum === 'new');
  assert.equal(replacement.scope, pin);
  assert.deepEqual(actionFor(replacement), {
    action: 'install',
    hub: 'docs',
    name: 'guide',
    checksum: 'new',
  });
});

it('lists each pin once per hub and preserves other versions and hubs', () => {
  const skill = { name: 'guide', checksum: 'v1' };
  const server = { name: 'guide', checksum: 'v1', server: { name: 'guide' } };
  const items = listings({
    hubs: {
      docs: {
        items: [skill, skill, server, server, { ...skill, checksum: 'v2' }],
      },
      archive: { items: [skill] },
    },
  }).filter(row => row.name === 'guide');
  assert.deepEqual(
    items.map(row => row.id),
    [
      'skills_docs_guide_v1',
      'servers_docs_guide_v1',
      'skills_docs_guide_v2',
      'skills_archive_guide_v1',
    ]
  );
});

it('marks what Vespiary or a hub key vouches for, and nothing else', () => {
  const kind = { kind: 'ollama', group: 'agent', label: 'Ollama (local)' };
  assert.equal(markOf(listing(kind, [], 0)), 'builtIn');
  const server = { name: 'notes', version: '1', status: 'verified' };
  const rows = new Map(
    listings({
      servers: { own: { server: { name: 'own', version: 'local' } } },
      hubs: {
        docs: { items: [server, { ...server, name: 'x', status: 'unsigned' }] },
      },
      registry: [server],
    }).map(row => [`${row.hub}/${row.name}`, row])
  );
  assert.equal(markOf(rows.get('docs/notes')), 'verified');
  // The mark says it.
  assert.equal(rows.get('docs/notes').meta, '1');
  assert.equal(rows.get('docs/x').meta, '1 · unsigned');
  for (const id of ['docs/x', '/own', '/filesystem', 'MCP Registry/notes']) {
    assert.equal(markOf(rows.get(id)), undefined, id);
  }
});

describe('Integrations page sections', () => {
  it('has a section and a title for every group the server lists', () => {
    assert.deepEqual(
      SECTIONS.flatMap(section => (section.group ? [section.group] : [])),
      [...INTEGRATION_GROUPS]
    );
    assert.deepEqual(Object.keys(GROUP_TITLES), [...INTEGRATION_GROUPS]);
  });

  it('links each group to its section', () => {
    assert.equal(sectionOf('agent'), 'agents');
    assert.equal(sectionOf('file'), 'files');
    assert.equal(sectionOf('ci'), 'runners');
    assert.equal(sectionOf('nope'), 'all');
    assert.equal(sectionPath('all'), '/integrations');
    assert.equal(sectionPath('chat'), '/integrations/chat');
  });

  it('gives each integration a page of its own, below its section', () => {
    assert.equal(
      integrationPath({ group: 'file', ref: 'fr_1' }),
      '/integrations/files/fr_1'
    );
    assert.equal(
      integrationPath({ group: 'chat', ref: 'a/b' }),
      '/integrations/chat/a%2Fb'
    );
    const [card] = runnerCards([{ id: 'rn_1', kind: 'claude', name: 'ci' }]);
    assert.equal(card?.destination, '/integrations/runners/rn_1');
  });

  it('names what uses an integration', () => {
    assert.equal(
      usersText([
        { kind: 'project', name: 'site' },
        { kind: 'runner-pool', name: 'ci' },
      ]),
      'project site, runner pool ci'
    );
  });
});

/**
 * Every text child of a rendered tree, in order, with the small components
 * that only choose between buttons rendered in place.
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

  return componentTexts(node);
};

/**
 * @param {any} node - A rendered component
 * @returns {string[]} Its labels and text
 */
const componentTexts = ({ type, props = {} }) => {
  switch (type?.name) {
    case 'RemoveAction':
    case 'SignInButton':
    case 'NextStep':
    case 'ItemActions':
    case 'PageActions':
    case 'SignInAction':
      return texts(type(props));
    case 'ActionButton':
      return texts(props.label ?? props.children);
    case 'CardAction':
    case 'IconButton':
      return [props.label];
    default:
      return texts([
        props['aria-label'],
        props.leading,
        props.children,
        props.remove,
      ]);
  }
};

/**
 * A card's text, for an integration as the server lists it.
 *
 * @param {Record<string, unknown>} fields - What differs from an account
 * @param {Record<string, unknown>} [props] - What differs from a card in a list
 * @returns {string[]} The text pieces
 */
const card = (fields, props) =>
  texts(
    IntegrationItem({
      item: {
        id: 'agent:ac_1',
        ref: 'ac_1',
        group: 'agent',
        kind: 'codex',
        name: 'default',
        status: 'ok',
        detail: null,
        usedBy: 0,
        users: [],
        checkedAt: null,
        acceptance: { person: 'Owner', at: 1 },
        signIn: false,
        removable: true,
        ...fields,
      },
      reload: () => {},
      onSignIn: () => {},
      onPair: () => {},
      ...props,
    })
  );

/** An unpaired WhatsApp channel, as the server lists it. */
const UNPAIRED = {
  id: 'chat:wa',
  ref: 'wa',
  group: 'chat',
  kind: 'whatsapp',
  name: 'Team',
  status: 'needs_pairing',
  detail: 'no group yet · no phone linked yet',
};

describe('integration card', () => {
  it('hides agent sign-in without admin rights', t => {
    const previous = authState.value;
    t.after(() => {
      authState.value = previous;
    });
    authState.value = null;
    assert.ok(!card({ signIn: true, status: 'untested' }).includes('Sign in'));
    assert.ok(!card({ signIn: true }).includes('Sign in again'));
  });

  it('keeps guided renewal in view for owners', t => {
    const previous = authState.value;
    t.after(() => {
      authState.value = previous;
    });
    authState.value = /** @type {any} */ ({
      user: { rights: { admin: true } },
    });
    for (const fields of [
      {},
      { status: 'failing', lastErrorClass: 'network' },
      { status: 'disabled' },
      { cooldownUntil: Date.now() + 60000 },
    ]) {
      assert.ok(card({ signIn: true, ...fields }).includes('Sign in again'));
    }
    for (const fields of [
      { signIn: false },
      { signIn: true, acceptance: null },
    ]) {
      assert.ok(!card(fields).some(text => text.startsWith('Sign in')));
    }
    assert.ok(!card({ signIn: true }).includes('Sign in'));
    assert.ok(card({ signIn: true, status: 'untested' }).includes('Sign in'));
    assert.ok(
      !card({ signIn: true, status: 'untested', hasSecret: true }).includes(
        'Sign in'
      )
    );
    assert.ok(card({ signIn: true, hasSecret: false }).includes('Sign in'));
    assert.ok(
      card({
        signIn: true,
        status: 'failing',
        lastErrorClass: 'auth',
      }).includes('Sign in')
    );
    assert.ok(
      !card({
        signIn: true,
        status: 'failing',
        lastErrorClass: 'network',
      }).includes('Sign in')
    );
    assert.ok(
      card({
        id: 'git:ga_1',
        group: 'git',
        kind: 'github',
        status: 'failing',
        lastErrorClass: 'auth',
        signIn: true,
      }).includes('Sign in')
    );
    assert.ok(!card({ signIn: false, status: 'untested' }).includes('Sign in'));
  });

  it('offers an owner the same sign-in on an agent’s own page', t => {
    const previous = authState.value;
    t.after(() => {
      authState.value = previous;
    });
    const page = { onRemoved: () => {} };
    authState.value = null;
    assert.ok(!card({ signIn: true }, page).includes('Sign in again'));
    authState.value = /** @type {any} */ ({
      user: { rights: { admin: true } },
    });
    for (const fields of [{}, { status: 'disabled' }]) {
      assert.ok(
        card({ signIn: true, ...fields }, page).includes('Sign in again')
      );
    }
    assert.ok(
      !card({ signIn: true, acceptance: null }, page).some(text =>
        text.startsWith('Sign in')
      )
    );
  });

  it('separates account removal and omits it for local runtimes', () => {
    assert.ok(card({}).includes('Disconnect default'));
    const runtime = card({
      id: 'agent:ollama',
      ref: 'ollama',
      kind: 'ollama',
      name: 'Ollama',
      removable: false,
    });
    assert.ok(!runtime.includes('Disconnect Ollama'));
  });
});

describe('a step left to do', () => {
  it('pairs a channel that pairs by QR code right on its card', () => {
    assert.ok(pairsHere(UNPAIRED));
    /** @type {string[]} */
    const text = card(UNPAIRED);
    assert.ok(text.includes('Pair Team'));
    assert.ok(
      text.indexOf('Pair Team') < text.indexOf('Test Team'),
      'the step comes first'
    );
    assert.ok(text.includes('Open Team'));
  });

  it('pairs nothing that does not pair by QR code, or is not unpaired', () => {
    assert.ok(!pairsHere({ ...UNPAIRED, kind: 'telegram' }));
    assert.ok(!pairsHere({ ...UNPAIRED, status: 'failing' }));
    assert.ok(!pairsHere({ ...UNPAIRED, status: 'ok' }));
    assert.ok(!card({ ...UNPAIRED, status: 'failing' }).includes('Pair Team'));
  });

  it('avoids a second link alongside Set up', () => {
    const text = card({
      id: 'file:web',
      ref: 'web',
      group: 'file',
      kind: 'sftp',
      status: 'needs_setup',
    });
    assert.ok(text.includes('Set up default'));
    assert.ok(text.indexOf('Set up default') < text.indexOf('Test default'));
    assert.ok(!text.includes('Open default'));
    assert.ok(!card({}).includes('Set up default'));
  });
});

describe('integration descriptions', () => {
  it('starts with the kind, unless the detail names it already', () => {
    assert.equal(
      describeIntegration({
        kind: 'github',
        group: 'git',
        detail: 'github.com · token · default',
      }),
      'GitHub · github.com · token · default'
    );
    assert.equal(
      describeIntegration({
        kind: 'claude',
        group: 'agent',
        detail: 'Claude Code OAuth token',
      }),
      'Claude Code OAuth token'
    );
    assert.equal(
      describeIntegration({ kind: 'telegram', group: 'chat', detail: null }),
      'Telegram'
    );
  });
});

describe('Add integration', () => {
  it('counts the integrations of each kind, by group', () => {
    const counts = countByKind([
      { group: 'agent', kind: 'claude' },
      { group: 'agent', kind: 'claude' },
      { group: 'git', kind: 'github' },
    ]);

    assert.equal(counts.get('agent:claude'), 2);
    assert.equal(counts.get('git:github'), 1);
    assert.equal(counts.get('chat:slack'), undefined);
  });
});

const { activityRow, mergeActivity } =
  await import('../integrations/activity.mjs');
it('joins legacy receipts and distinguishes rollbacks and failed pulls', () => {
  /** @type {{action: 'mcp-server.install'; target: string; data: {checksum: string; kind?: never}}} */
  const row = {
    action: 'mcp-server.install',
    target: 'guide',
    data: { checksum: 'c' },
  };
  const entry = activityRow(row, [
    { kind: 'skill', checksum: 'c', version: '2' },
  ]);
  assert.equal(entry.category, 'skills');
  assert.equal(entry.after, '2');
  const rollback = activityRow(
    {
      ...row,
      data: { kind: 'skill', rollback: true, before: '2', after: '1' },
    },
    []
  );
  assert.equal(rollback.event, 'rollback');
  const failed = activityRow(
    {
      target: 'laptop',
      action: 'models.pull',
      data: { error: 'offline', model: 'test' },
    },
    []
  );
  assert.equal(failed.node, 'laptop');
  assert.equal(failed.event, 'failed pull');
  assert.equal(activityRow({ action: 'job.delete', data: {} }, []), undefined);
});

it('shows verified receipts once and keeps older pins after audit retention', () => {
  const old = {
    at: 1,
    hub: 'docs',
    kind: 'skill',
    name: 'guide',
    version: '1',
    checksum: 'c1',
  };
  const recent = { ...old, at: 2, version: '2', checksum: 'c2' };
  const rows = [
    {
      at: 3,
      actor: 'owner',
      action: 'mcp-server.install',
      target: 'guide',
      data: { hub: 'docs', checksum: 'c2' },
    },
  ];
  const merged = mergeActivity(rows, [old, recent], true);
  assert.equal(merged.length, 2);
  assert.equal(merged[0].receipt, recent);
  assert.equal(merged[1].after, '1');
  assert.equal(mergeActivity(rows, [old, recent], false).length, 1);
});

it('shows legacy Git sign-ins without guessing whether they created the account', () => {
  const row = activityRow(
    {
      action: 'git.account.signin',
      target: 'git_1',
      via: 'device-flow',
      data: { method: 'oauth', host: 'github.com' },
    },
    []
  );
  assert.equal(row?.category, 'git');
  assert.equal(row?.event, 'sign-in');
  assert.equal(row?.name, 'git_1');
});

it('says in the history what happened to what, without ids or raw words', async () => {
  const { toLogRow } = await import('../integrations/activity-rows.mjs');
  const account = `ac_${'1'.repeat(22)}`;
  const node = `n_${'1'.repeat(22)}`;
  const names = new Map([
    [account, 'Work'],
    [node, 'mac'],
  ]);
  /**
   * @param {any} entry - Audit entry
   * @returns {string[]} The event, description, category, node, and level cells
   */
  const line = entry => {
    const row = toLogRow(activityRow({ at: 1, data: {}, ...entry }, []), names);
    return [row.event, row.description, row.category, row.node, row.level];
  };
  assert.deepEqual(line({ action: 'account.update', target: account }), [
    'Updated',
    'Work',
    'Agents',
    '',
    'info',
  ]);
  assert.equal(
    line({ action: 'account.delete', target: `ac_${'2'.repeat(22)}` })[1],
    'An account'
  );
  assert.deepEqual(
    line({
      action: 'models.pull',
      target: node,
      data: { model: 'qwen3:8b', error: 'offline' },
    }),
    ['Download failed', 'qwen3:8b', 'Models', 'mac', 'error']
  );
  assert.deepEqual(
    line({
      action: 'login-tool.install',
      target: `${node}:gh`,
      data: { node, tool: 'gh', outcome: 'success' },
    }),
    ['Installed', 'GitHub CLI', 'Git hosts', 'mac', 'info']
  );
  assert.equal(
    line({
      action: 'mcp-server.install',
      target: 'guide',
      data: { kind: 'skill', before: '1', after: '2' },
    })[1],
    'guide · 1 → 2'
  );
});

it('restores a saved view only on a bare route and redirects legacy links', () => {
  const query = new URLSearchParams();
  assert.equal(integrationView(undefined, 'files', query), 'files');
  for (const saved of [null, 'obsolete', 'overview']) {
    assert.equal(integrationView(undefined, saved, query), 'installed');
  }
  assert.equal(integrationView('overview', 'git', query), 'installed');
  assert.equal(integrationView('agents', 'files', query), 'agents');
  assert.equal(integrationView('ci', null, query), 'runners');
  assert.equal(integrationView('catalogue', null, query), 'marketplace');
  assert.equal(integrationView('all', null, query), 'installed');
  assert.equal(
    integrationView(undefined, 'git', new URLSearchParams('view=activity')),
    'installed'
  );
});

it('counts sign-in, terms, broken connections and missing CLI nodes once each', async () => {
  const { attentionCounts, integrationTabs } =
    await import('../integrations/navigation.mjs');
  const items = [
    {
      kind: 'codex',
      group: 'agent',
      signIn: true,
      acceptance: true,
      status: 'untested',
    },
    { kind: 'claude', group: 'agent', status: 'ok' },
    { kind: 'git', group: 'git', status: 'failing' },
    { kind: 'ollama', group: 'agent', status: 'failing' },
    { kind: 'codex', group: 'agent', status: 'disabled' },
    { kind: 'chat', group: 'chat', status: 'ok' },
  ];
  const nodes = ['codex,claude', 'optional'].map(names => ({
    report: {
      items: names
        .split(',')
        .map(name => ({ id: `agent:${name}`, state: 'missing' })),
    },
  }));
  const counts = attentionCounts(items, nodes);
  const tabs = integrationTabs(counts, false);
  assert.equal(
    tabs.find(tab => tab.id === 'agents')?.text,
    'Agents · 3 needing attention'
  );
  assert.equal(
    tabs.find(tab => tab.id === 'installed')?.text,
    'Installed · 5 needing attention'
  );
  assert.equal(tabs.find(tab => tab.id === 'marketplace')?.text, 'Marketplace');
  assert.equal(tabs[0]?.id, 'installed');
  assert.equal(
    tabs.some(tab => tab.id === 'overview'),
    false
  );
  assert.equal(
    integrationTabs({}, true)[0]?.text,
    'Installed · Status unavailable'
  );
  assert.equal(
    integrationTabs({ git: 1 }, true)[0]?.text,
    'Installed · 1 needing attention, Status unavailable'
  );
  assert.deepEqual(counts, {
    agent: 3,
    git: 1,
    models: 1,
  });
});

it('opens each older address below Integrations before an integration’s page', async () => {
  const source = await readFile(
    new URL('../../routes.mjs', import.meta.url),
    'utf8'
  );
  const routes = source.slice(source.indexOf('const ROUTES'));
  const patterns = [...routes.matchAll(/^\s*\[?\s*'(\/[^']*)',/gm)].map(
    found => found[1] ?? ''
  );
  /**
   * @param {string} path - An address
   * @returns {string | undefined} The first matching pattern, if any.
   */
  const first = path => patterns.find(pattern => match(pattern, path));

  for (const [path, pattern] of [
    ['/integrations/marketplace/servers_x', '/integrations/marketplace/:id'],
    ['/integrations/catalogue/telegram', '/integrations/catalogue/:id'],
    ['/integrations/models/qwen3', '/integrations/models/:name'],
    ['/integrations/git/checks', '/integrations/git/checks'],
    ['/integrations/agents/ollama', '/integrations/agents/ollama'],
    ['/integrations/agents/mlx', '/integrations/agents/mlx'],
    ['/integrations/agents/ac_1', '/integrations/:section/:ref'],
    ['/integrations/chat', '/integrations/:section'],
  ]) {
    assert.equal(first(path ?? ''), pattern);
  }
  for (const runtime of ['ollama', 'mlx']) {
    assert.match(
      routes,
      new RegExp(
        `'/integrations/agents/${runtime}',[^\\]]*to="/settings/providers/${runtime}"`
      )
    );
  }
});
