import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { z } from 'zod';

import { swarmSchema } from '../../../../src/config/sections/agents.mjs';
import { runnersSchema } from '../../../../src/config/sections/runners.mjs';
import {
  entryKeys,
  matchSummary,
  searchSettings,
  settingsIndex,
  settingsPath,
} from '../settings-search.mjs';

/**
 * A JSON Schema object of the given properties.
 *
 * @param {Record<string, any>} properties - The properties
 * @returns {any} The schema
 */
const object = properties => ({ type: 'object', properties });

const text = { type: 'string' };
const flag = { type: 'boolean' };
const list = { type: 'array', items: text };

/** Settings sections shaped like the daemon's. */
const SECTIONS = {
  instance: object({ name: text, publicUrl: text }),
  orchestrator: object({
    statusLine: flag,
    guard: object({ nudgeAfterIdleSec: { type: 'integer' } }),
  }),
  providers: object({
    claude: object({ enabled: flag, extraArgs: list, permissionMode: text }),
    codex: object({ enabled: flag, extraArgs: list, sandbox: text }),
  }),
  messaging: object({
    progress: object({ level: text }),
    voice: object({ transcriber: text }),
  }),
};
const NAMES = Object.keys(SECTIONS);
const INDEX = settingsIndex(SECTIONS);

/**
 * What a search over the fixture matched, in a form easy to compare.
 *
 * @param {string} query - The search
 * @returns {any} The matched paths, and per section its count, entries and
 * whether it was named
 */
const search = query => {
  const found = searchSettings(INDEX, NAMES, query);
  if (!found) {
    return null;
  }

  return {
    paths: [...found.paths],
    sections: Object.fromEntries(
      [...found.sections].map(([name, matches]) => [
        name,
        { ...matches, entries: Object.fromEntries(matches.entries) },
      ])
    ),
  };
};

describe('entryKeys', () => {
  it('gives one tab per entry when every property is an object of one kind', () => {
    assert.deepEqual(entryKeys(SECTIONS.providers), ['claude', 'codex']);
  });

  it('links different groups and standalone settings to their tabs', () => {
    const messaging = object({
      ...SECTIONS.messaging.properties,
      web: object({ enabled: flag }),
      channels: list,
    });
    assert.deepEqual(entryKeys(SECTIONS.messaging), ['progress', 'voice']);
    assert.deepEqual(entryKeys(messaging), [
      'progress',
      'voice',
      'web',
      'general',
    ]);
    const items = settingsIndex({ messaging });
    for (const [query, tab] of [
      ['transcriber', 'voice'],
      ['channels', 'general'],
      ['general channels', 'general'],
    ]) {
      const result = searchSettings(items, ['messaging'], query);
      assert.deepEqual(
        [...(result?.sections.get('messaging')?.entries ?? [])],
        [[tab, 1]]
      );
    }
    for (const tab of ['web', 'voice']) {
      const result = searchSettings(items, ['messaging'], `messaging ${tab}`);
      assert.deepEqual(result?.sections.get('messaging'), {
        count: 0,
        entries: new Map([[tab, 0]]),
        named: true,
      });
    }
    assert.equal(items.at(-1)?.path, 'messaging.channels');
  });

  it('keeps one form for sections with plain fields', () => {
    assert.equal(entryKeys(SECTIONS.orchestrator), null);
    assert.equal(entryKeys(SECTIONS.instance), null);
  });

  it('opens General first when Swarm gains a Spawn tab', () => {
    const swarm = z.toJSONSchema(swarmSchema, { io: 'input' });
    assert.deepEqual(entryKeys(swarm, 'swarm'), [
      'general',
      'mergeQueue',
      'memory',
      'spawn',
      'review',
    ]);
  });

  it('keeps one form for a single group', () => {
    assert.equal(entryKeys(object({ gate: object({ enabled: flag }) })), null);
  });
});

describe('settingsIndex', () => {
  it('lists every setting and fieldset with its entry tab', () => {
    const paths = INDEX.map(item => `${item.path}@${item.entry ?? ''}`);

    assert.ok(paths.includes('orchestrator.guard@'));
    assert.ok(paths.includes('orchestrator.guard.nudgeAfterIdleSec@'));
    assert.ok(paths.includes('providers.codex.sandbox@codex'));
    assert.ok(!paths.some(path => path.startsWith('providers.claude@')));
  });
});

describe('searchSettings', () => {
  it('keeps runners a section match despite both manifest hints', () => {
    const runners = z.toJSONSchema(runnersSchema, { io: 'input' });
    const items = settingsIndex({ runners });
    const result = searchSettings(items, ['runners'], ' Runners ');
    assert.deepEqual(result?.sections.get('runners'), {
      count: 0,
      entries: new Map(),
      named: true,
    });
    assert.equal(result?.paths.size, 0);
  });

  it('finds nothing to mark for an empty search', () => {
    assert.equal(search(''), null);
    assert.equal(search('   '), null);
  });

  it('matches a key in every entry, case aside', () => {
    assert.deepEqual(search('EXTRAARGS'), {
      paths: ['providers.claude.extraArgs', 'providers.codex.extraArgs'],
      sections: {
        providers: { count: 2, entries: { claude: 1, codex: 1 }, named: false },
      },
    });
  });

  it('matches part of a label', () => {
    assert.deepEqual(search('permission')?.paths, [
      'providers.claude.permissionMode',
    ]);
  });

  it('matches help text', () => {
    assert.deepEqual(search('invite links')?.paths, ['instance.publicUrl']);
  });

  it('narrows by the entry or fieldset a setting is in', () => {
    assert.deepEqual(search('codex extra')?.paths, [
      'providers.codex.extraArgs',
    ]);
    assert.deepEqual(search('guard nudge')?.paths, [
      'orchestrator.guard.nudgeAfterIdleSec',
    ]);
  });

  it('matches a parent fieldset, not each of its fields', () => {
    assert.deepEqual(search('guard')?.paths, ['orchestrator.guard']);
  });

  it('opens a tab by its name without marking its fields', () => {
    assert.deepEqual(search('codex')?.sections, {
      providers: { count: 0, entries: { codex: 0 }, named: true },
    });
  });

  it('lists a section by its name or description', () => {
    assert.deepEqual(search('janitor'), { paths: [], sections: {} });
    assert.deepEqual(search('providers')?.sections, {
      providers: { count: 0, entries: {}, named: true },
    });
    assert.deepEqual(Object.keys(search('voice notes')?.sections ?? {}), [
      'messaging',
    ]);
  });

  it('matches a dotted path', () => {
    assert.deepEqual(search('providers.claude')?.paths, [
      'providers.claude.enabled',
      'providers.claude.extraArgs',
      'providers.claude.permissionMode',
    ]);
  });

  it('needs every word', () => {
    assert.deepEqual(search('extraargs sandbox'), { paths: [], sections: {} });
  });
});

describe('settingsPath', () => {
  it('links a section, an entry tab and the search', () => {
    assert.equal(settingsPath('instance'), '/settings/instance');
    assert.equal(
      settingsPath('providers', 'claude'),
      '/settings/providers/claude'
    );
    assert.equal(
      settingsPath('providers', null, 'extra args'),
      '/settings/providers?q=extra%20args'
    );
  });
});

/**
 * Matches of the given settings counts per section.
 *
 * @param {Record<string, number>} counts - Settings matched per section
 * @returns {any} The matches
 */
const matchesOf = counts => ({
  paths: new Set(),
  total: Object.values(counts).reduce((sum, count) => sum + count, 0),
  sections: new Map(
    Object.entries(counts).map(([section, count]) => [
      section,
      { count, entries: new Map(), named: count === 0 },
    ])
  ),
});

describe('matchSummary', () => {
  it('says nothing without a search and when nothing matches', () => {
    assert.equal(matchSummary(null), '');
    assert.equal(matchSummary(matchesOf({})), 'No settings match.');
  });

  it('counts settings and the sections they are in', () => {
    assert.equal(
      matchSummary(matchesOf({ janitor: 1 })),
      '1 setting in 1 section.'
    );
    assert.equal(
      matchSummary(matchesOf({ janitor: 2, runners: 1 })),
      '3 settings in 2 sections.'
    );
  });

  it('counts sections matched only by name apart', () => {
    assert.equal(matchSummary(matchesOf({ janitor: 0 })), '1 section matches.');
    assert.equal(
      matchSummary(matchesOf({ janitor: 0, runners: 0 })),
      '2 sections match.'
    );
    assert.equal(
      matchSummary(matchesOf({ executor: 1, providers: 0 })),
      '1 setting in 1 section. 1 more section matches.'
    );
  });
});

it('finds Cluster and its Tunnel tab', () => {
  const cluster = object({ tunnel: object({ pingSec: { type: 'integer' } }) });
  const found = searchSettings(
    settingsIndex({ cluster }),
    ['cluster'],
    'tunnel'
  );
  assert.deepEqual(entryKeys(cluster), ['tunnel']);
  assert.ok(found?.sections.get('cluster')?.named);
  assert.ok(found.sections.get('cluster')?.entries.has('tunnel'));
});
