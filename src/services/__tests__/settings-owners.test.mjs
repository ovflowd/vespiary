import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { z } from 'zod';

import { SECTION_SCHEMAS } from '#config/settings.mjs';

import {
  protectedChannelOptions,
  protectedProjectFields,
  protectedSettings,
} from '../settings-owners.mjs';

/** @import { SettingsSection } from '#config/types.d.ts' */

/**
 * The path of every setting, with a list or a free map as one.
 *
 * @param {any} schema - A JSON Schema
 * @param {string[]} path - Where it is
 * @returns {string[][]} The paths
 */
const leaves = (schema, path) =>
  schema.type === 'object' && schema.properties
    ? Object.entries(schema.properties).flatMap(([key, value]) =>
        leaves(value, [...path, key])
      )
    : [path];

/**
 * Whether changing one setting needs a fresh passkey.
 *
 * @param {string[]} path - The setting, its section first
 * @returns {boolean} True when it does
 */
const isProtected = ([section = '', ...rest]) => {
  const after = rest.reduceRight(
    (value, key) => ({ [key]: value }),
    /** @type {any} */ ('changed')
  );

  return (
    protectedSettings(/** @type {SettingsSection} */ (section), {}, after)
      .length > 0
  );
};

const all = Object.entries(SECTION_SCHEMAS).flatMap(([section, schema]) =>
  leaves(z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' }), [
    section,
  ])
);

/** Sections no part of which changes without a passkey. */
const WHOLE = [
  'dashboard',
  'executor',
  'gitPolicy',
  'mergeQueue',
  'security',
  'janitor',
  'runners',
  'updates',
];

describe('settings for owners', () => {
  it('are these, and any setting nobody has decided about', () => {
    const found = all
      .filter(isProtected)
      .filter(([section = '']) => !WHOLE.includes(section))
      .filter(([section]) => section !== 'providers')
      .map(path => path.join('.'));
    assert.deepEqual(found.toSorted(), [
      'instance.publicUrl',
      // Compared by channel when it is a list, below.
      'messaging.channels',
      'messaging.voice.openai.apiKey',
      'messaging.voice.openai.baseUrl',
      'messaging.voice.openai.model',
      'messaging.voice.transcriber',
      'messaging.voice.whisperCpp.binary',
      'messaging.voice.whisperCpp.model',
      'orchestrator.promptAppend',
      'swarm.defaultMode',
      'swarm.mergeQueue.repair.models',
      'swarm.review.autoCleanUp',
      'swarm.review.autoShipWhenTriaged',
      'swarm.review.convergence',
      'swarm.review.enabled',
      'swarm.review.paused',
      'swarm.stallTimeoutMin',
    ]);

    for (const section of WHOLE) {
      const open = all
        .filter(path => path[0] === section)
        .filter(path => !isProtected(path));
      assert.deepEqual(open, [], section);
    }

    assert.ok(isProtected(['swarm', 'brandNew']));
    assert.ok(isProtected(['requests2', 'brandNew']));
  });

  it('are what starts an agent, for every provider', () => {
    const open = new Set(
      all
        .filter(([section]) => section === 'providers')
        .filter(path => !isProtected(path))
        .map(path => path[2])
    );
    assert.deepEqual([...open].toSorted(), [
      'enabled',
      'maxConcurrentJobs',
      'model',
      'preferredModels',
    ]);
  });

  it('compares values, so a whole section names only what changes', () => {
    const before = {
      claude: { enabled: true, command: 'claude', env: { A: '1' } },
    };
    /**
     * @param {any} after - The new providers
     * @returns {string[]} What the change loosens.
     */
    const changed = after =>
      protectedSettings('providers', before, after).map(path => path.join('.'));
    assert.deepEqual(changed(structuredClone(before)), []);
    assert.deepEqual(
      changed({ claude: { ...before.claude, enabled: false } }),
      []
    );
    assert.deepEqual(
      changed({ claude: { enabled: true, command: 'claude' } }),
      ['providers.claude.env.A']
    );
    assert.deepEqual(changed({ claude: 'off' }), ['providers.claude']);
    assert.deepEqual(changed({}), [
      'providers.claude.command',
      'providers.claude.env.A',
    ]);
  });

  it('are the server of a chat channel, found by its id', () => {
    const before = {
      channels: [
        { id: 'a', options: { apiRoot: 'https://one.example' } },
        { id: 'b', options: { phone: '1' } },
      ],
    };
    /**
     * @param {any[]} channels - The new channels
     * @returns {string[][]} What each change loosens.
     */
    const changed = channels =>
      protectedSettings('messaging', before, { channels });
    assert.deepEqual(changed(before.channels.toReversed()), []);
    assert.deepEqual(changed([]), []);
    assert.deepEqual(
      changed([{ id: 'b', label: 'x', options: { phone: '2' } }]),
      []
    );
    assert.deepEqual(
      changed([{ id: 'b', options: { apiRoot: 'https://one.example' } }]),
      [['messaging', 'channels', 'b', 'apiRoot']]
    );
    // What a newer version stored is compared as it is.
    assert.deepEqual(
      protectedSettings('messaging', { channels: [null] }, before),
      [['messaging', 'channels', 'a', 'apiRoot']]
    );
    assert.deepEqual(
      protectedChannelOptions(undefined, { options: { brandNew: true } }),
      ['brandNew']
    );
  });
});

/**
 * The fields for owners a change of a project touches.
 *
 * @param {any} before - The project
 * @param {Record<string, unknown>} after - The change
 * @returns {string[]} Their paths
 */
const changedFields = (before, after) =>
  protectedProjectFields(before, after).map(path => path.join('.'));

describe('fields of a project for owners', () => {
  const git = { sourceKind: 'git', source: 'https://a.example/r.git' };

  it('are its folder here, its default branch once it exists, its setup command and its rules', () => {
    assert.deepEqual(
      changedFields(null, { ...git, name: 'web', defaultBranch: 'main' }),
      []
    );
    assert.deepEqual(
      changedFields(null, { sourceKind: 'path', source: '/srv' }),
      ['source']
    );
    assert.deepEqual(
      changedFields(git, { source: 'https://b.example/r.git' }),
      []
    );
    assert.deepEqual(changedFields(git, { source: 'file:///srv/r.git' }), [
      'source',
    ]);
    assert.deepEqual(changedFields(git, { defaultBranch: 'next' }), [
      'defaultBranch',
    ]);
    for (const before of [null, git]) {
      assert.deepEqual(changedFields(before, { setupCommand: 'npm ci' }), [
        'setupCommand',
      ]);
      assert.deepEqual(changedFields(before, { setupCommand: null }), []);
    }
    assert.deepEqual(
      changedFields(git, {
        pushBranches: true,
        labels: ['x'],
        providerOverrides: {
          claude: { model: 'opus' },
          ci: { enabled: true },
          spawn: { enabled: false },
          review: { maxRounds: 3 },
        },
      }),
      []
    );
    assert.deepEqual(
      changedFields(git, {
        providerOverrides: {
          gitPolicy: { delivery: 'push' },
          mergeQueue: { enabled: true },
          land: { checks: [] },
          protectedBranches: ['next'],
          jobBranchPatterns: ['feat/*'],
          review: { enabled: false },
          brandNew: 'x',
        },
      }),
      [
        'providerOverrides.gitPolicy.delivery',
        'providerOverrides.mergeQueue.enabled',
        'providerOverrides.land.checks',
        'providerOverrides.protectedBranches',
        'providerOverrides.jobBranchPatterns',
        'providerOverrides.review.enabled',
        'providerOverrides.brandNew',
      ]
    );
  });
});
