import assert from 'node:assert/strict';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import { describe, it } from 'node:test';

import { z } from 'zod';

import { PROVIDER_IDS } from '#config/constants.mjs';
import { SECTION_SCHEMAS } from '#config/settings.mjs';

import { projectSettings } from '../merge-policy.mjs';
import { createSchema, updateSchema } from '../projects.mjs';
import { reviewPolicy } from '../review/policy.mjs';
import {
  ownerNewProjectFields,
  ownerProjectFields,
  ownerSettings,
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
      'instance.gitLinkApps',
      'instance.publicUrl',
      'messaging.approvals.inDm',
      'messaging.approvals.inDmKinds',
      // Compared by channel when it is a list, below.
      'messaging.channels',
      'messaging.voice.openai.apiKey',
      'messaging.voice.openai.baseUrl',
      'messaging.voice.openai.model',
      'messaging.voice.transcriber',
      'messaging.voice.whisperCpp.binary',
      'messaging.voice.whisperCpp.model',
      'messaging.web.retentionDays',
      'orchestrator.promptAppend',
      'swarm.defaultMode',
      'swarm.mergeQueue.repair.models',
      'swarm.parkedRetryHours',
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

  it('are the chat notifications, without a passkey', () => {
    const after = { notifications: { defaults: { approvals: 'never' } } };
    assert.deepEqual(protectedSettings('messaging', {}, after), []);
    assert.deepEqual(ownerSettings('messaging', {}, after), [
      'messaging.notifications.defaults.approvals',
    ]);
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
          review: { enabled: false },
          ciRepair: { enabled: true },
          brandNew: 'x',
        },
      }),
      [
        'providerOverrides.gitPolicy.delivery',
        'providerOverrides.mergeQueue.enabled',
        'providerOverrides.land.checks',
        'providerOverrides.protectedBranches',
        'providerOverrides.review.enabled',
        'providerOverrides.ciRepair.enabled',
        'providerOverrides.brandNew',
      ]
    );
  });
});

/** What whoever manages every project changes, a new setting not among them. */
const OPEN = [
  'instance.issueBase',
  'instance.name',
  'instance.timezone',
  'landing.countOwnApprovals',
  'landing.minApprovals',
  'landing.orchestratorApproves',
  'messaging.approvals.reactions',
  'messaging.approvals.timeoutSec',
  'messaging.attachments.maxBytes',
  'messaging.attachments.types',
  'messaging.progress.dailyBrief',
  'messaging.progress.level',
  'messaging.rateLimit.perHour',
  'messaging.web.enabled',
  'orchestrator.account',
  'orchestrator.accountFailover',
  'orchestrator.console.defaultSize.columns',
  'orchestrator.console.defaultSize.rows',
  'orchestrator.console.resizeToFitViewer',
  'orchestrator.effort',
  'orchestrator.enabled',
  'orchestrator.fallbacks',
  'orchestrator.guard.heartbeatAfterMin',
  'orchestrator.guard.nudgeAfterIdleSec',
  'orchestrator.guard.nudgeCooldownSec',
  'orchestrator.guard.restartAfterIdleSec',
  'orchestrator.guard.restartMinIntervalSec',
  'orchestrator.guard.usageLimitAlert',
  'orchestrator.mode',
  'orchestrator.model',
  'orchestrator.provider',
  'orchestrator.routing',
  'orchestrator.statusLine',
  'providers.claude.enabled',
  'providers.claude.preferredModels',
  'providers.codex.enabled',
  'providers.codex.preferredModels',
  'providers.copilot.enabled',
  'providers.copilot.model',
  'providers.copilot.preferredModels',
  'providers.grok.enabled',
  'providers.grok.model',
  'providers.grok.preferredModels',
  'providers.mlx.enabled',
  'providers.mlx.maxConcurrentJobs',
  'providers.mlx.model',
  'providers.mlx.preferredModels',
  'providers.ollama.enabled',
  'providers.ollama.maxConcurrentJobs',
  'providers.ollama.model',
  'providers.ollama.preferredModels',
  'providers.opencode.enabled',
  'providers.opencode.preferredModels',
  'providers.perplexity.enabled',
  'providers.perplexity.model',
  'providers.perplexity.preferredModels',
  'requests.standingAnswers',
  'swarm.account',
  'swarm.accountFailover',
  'swarm.effort',
  'swarm.fallbackEfforts',
  'swarm.fallbacks',
  'swarm.jobTimeoutMin',
  'swarm.maxAttempts',
  'swarm.maxConcurrentJobs',
  'swarm.memory.auto',
  'swarm.memory.loadPerCpu',
  'swarm.memory.maxTotal',
  'swarm.memory.pressureAvg10',
  'swarm.memory.reserveForHost',
  'swarm.memoryEmbeddingModel',
  'swarm.memorySuggestionModels',
  'swarm.memoryTokens',
  'swarm.model',
  'swarm.nodeModels',
  'swarm.provider',
  'swarm.review.account',
  'swarm.review.accountFailover',
  'swarm.review.autoExtend',
  'swarm.review.autoExtendRounds',
  'swarm.review.maxRounds',
  'swarm.review.maxTotalRounds',
  'swarm.review.provider',
  'swarm.review.softLimit',
  'swarm.spawn.enabled',
  'swarm.spawn.maxDepth',
  'swarm.spawn.maxPerJob',
  'swarm.spawn.maxPerProject',
  'swarm.spawn.parkOnFailure',
  'swarm.spawn.perMinute',
  'swarm.spawn.requireApproval',
];

/**
 * @param {string[]} path - A field
 * @returns {[string, Record<string, unknown>]} Its name and a change of it
 */
const only = path => [
  path.join('.'),
  /** @type {Record<string, unknown>} */ (
    path.reduceRight(
      (value, key) => ({ [key]: value }),
      /** @type {any} */ ('changed')
    )
  ),
];

/**
 * Every field of a project, as a change that sets only it.
 *
 * @returns {[string, Record<string, unknown>][]} Its name and the change
 */
const projectFields = () => {
  const top = new Set(
    [...createSchema.options, updateSchema].flatMap(schema =>
      Object.keys(schema.shape)
    )
  );
  const review = /** @type {any} */ (
    z.toJSONSchema(reviewPolicy, { io: 'input', unrepresentable: 'any' })
  ).properties;
  const overrides = [...Object.keys(projectSettings.shape), ...PROVIDER_IDS];

  return [
    ...[...top]
      .filter(key => !['providerOverrides', 'expectedVersion'].includes(key))
      .map(key => only([key])),
    ...overrides
      .filter(key => key !== 'review')
      .map(key => only(['providerOverrides', key])),
    ...Object.keys(review)
      .filter(key => !['reviewer', 'fix'].includes(key))
      .map(key => only(['providerOverrides', 'review', key])),
    ...['reviewer', 'fix'].flatMap(target =>
      Object.keys(review[target].properties).map(key =>
        only(['providerOverrides', 'review', target, key])
      )
    ),
  ];
};

describe('what somebody who is no owner may set', () => {
  const git = {
    sourceKind: 'git',
    source: 'https://a.example/r.git',
    providerOverrides: {},
  };
  /** Open to who manages the project. */
  const managed = [
    'sync',
    'reviewInstall',
    'pushBranches',
    'providerOverrides.ci',
    'providerOverrides.issues',
    'providerOverrides.spawn',
    'providerOverrides.rules',
    ...PROVIDER_IDS.map(id => `providerOverrides.${id}`),
    'providerOverrides.review.softLimit',
    'providerOverrides.review.maxRounds',
    'providerOverrides.review.autoExtend',
    'providerOverrides.review.autoExtendRounds',
    'providerOverrides.review.maxTotalRounds',
    ...['reviewer', 'fix'].flatMap(target =>
      ['provider', 'model', 'effort'].map(
        key => `providerOverrides.review.${target}.${key}`
      )
    ),
  ];
  /** Open only to who manages every project. */
  const everywhere = [
    'labels',
    ...['reviewer', 'fix'].flatMap(target =>
      ['accountId', 'accountFailover'].map(
        key => `providerOverrides.review.${target}.${key}`
      )
    ),
  ];
  /** For owners of the server. A field in none of the three fails here. */
  const owners = [
    'name',
    'sourceKind',
    'source',
    'autoPush',
    'remote',
    'defaultBranch',
    'setupCommand',
    'legacyCi',
    'providerOverrides.clone',
    'providerOverrides.cpu',
    'providerOverrides.stall',
    'providerOverrides.gitPolicy',
    'providerOverrides.jobBranchPatterns',
    'providerOverrides.protectedBranches',
    'providerOverrides.land',
    'providerOverrides.mergeQueue',
    'providerOverrides.ciRepair',
    ...[
      'convergence',
      'autoShipWhenTriaged',
      'enabled',
      'autoFix',
      'autoQueue',
      'template',
      'triage',
      'checks',
    ].map(key => `providerOverrides.review.${key}`),
  ];

  it('is named for every field of a project', () => {
    const fields = projectFields();

    assert.deepEqual(
      fields.map(([field]) => field).toSorted(),
      [...managed, ...everywhere, ...owners].toSorted()
    );

    for (const [field, change] of fields) {
      assert.deepEqual(
        ownerProjectFields(git, change, false),
        managed.includes(field) ? [] : [field],
        `project admin: ${field}`
      );
      assert.deepEqual(
        ownerProjectFields(git, change, true),
        owners.includes(field) ? [field] : [],
        `global admin: ${field}`
      );
    }
  });

  it('keeps what an owner set from being taken away', () => {
    const set = {
      ...git,
      providerOverrides: {
        land: {},
        review: { reviewer: { provider: 'claude', accountId: 'acc' } },
      },
    };
    /**
     * @param {Record<string, unknown>} providerOverrides - The new ones
     * @returns {string[]} What is for owners
     */
    const refused = providerOverrides =>
      ownerProjectFields(set, { providerOverrides }, false);

    assert.deepEqual(refused(set.providerOverrides), []);
    assert.deepEqual(refused({ review: set.providerOverrides.review }), [
      'providerOverrides.land',
    ]);
    assert.deepEqual(refused({ land: {} }), [
      'providerOverrides.review.reviewer.accountId',
    ]);
    // An empty policy is not a missing one, which inherits.
    assert.deepEqual(
      ownerProjectFields(git, { providerOverrides: { land: {} } }, true),
      ['providerOverrides.land']
    );
    assert.deepEqual(
      ownerProjectFields(
        git,
        { providerOverrides: { claude: { model: 'opus', account: 'a' } } },
        true
      ),
      ['providerOverrides.claude']
    );
  });

  it('takes its own host name for this server', t => {
    const mocked = t.mock.method(os, 'hostname', () => 'Build.Example.com');
    syncBuiltinESMExports();
    t.after(() => {
      mocked.mock.restore();
      syncBuiltinESMExports();
    });
    const fields = { name: 'web', sourceKind: 'git' };

    for (const source of [
      'https://build.example.com/web.git',
      'git@BUILD.example.com.:web.git',
    ]) {
      assert.deepEqual(
        ownerNewProjectFields({ ...fields, source }),
        ['source'],
        source
      );
    }
  });

  it('adds a Git project on another host and nothing of this server', () => {
    const fields = {
      name: 'web',
      sourceKind: 'git',
      source: 'git@host.example:org/web.git',
    };
    assert.deepEqual(ownerNewProjectFields({ ...fields, autoPush: true }), []);
    assert.deepEqual(
      ownerNewProjectFields({
        ...fields,
        autoPush: 'account',
        defaultBranch: 'main',
        setupCommand: 'npm ci',
      }),
      ['autoPush', 'defaultBranch', 'setupCommand']
    );

    for (const source of [
      'file:///srv/web.git',
      'https://localhost/web.git',
      'https://127.0.0.1/web.git',
      'ssh://git@[::1]/web.git',
      'https://build.localhost/web.git',
      'git@server:web.git',
      'https://nas.local/web.git',
      'ssh://git@NAS.local.:22/web.git',
      'https://localhost.localdomain4/web.git',
      'git@localhost6.localdomain6:web.git',
    ]) {
      assert.deepEqual(
        ownerNewProjectFields({ ...fields, source }),
        ['source'],
        source
      );
    }

    assert.deepEqual(
      ownerNewProjectFields({ name: 'web', sourceKind: 'path', source: '/' }),
      ['source']
    );
  });

  it('is named for every setting', () => {
    const open = all.filter(([section = '', ...rest]) => {
      const after = rest.reduceRight(
        (value, key) => ({ [key]: value }),
        /** @type {any} */ ('changed')
      );

      return (
        ownerSettings(/** @type {SettingsSection} */ (section), {}, after)
          .length === 0
      );
    });

    assert.deepEqual(open.map(path => path.join('.')).toSorted(), OPEN);
  });
});
