import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { mergePatch } from '../merge-patch.mjs';
import {
  defaultSettings,
  secretPaths,
  SECTION_SCHEMAS,
  SETTINGS_SECTIONS,
} from '../settings.mjs';

/**
 * Whether the cluster section takes these tunnel timings.
 *
 * @param {Record<string, unknown>} value - The `tunnel` value
 * @returns {boolean} True when it parses
 */
const tunnel = value =>
  SECTION_SCHEMAS.cluster.safeParse({ tunnel: value }).success;

describe('settings schema', () => {
  it('accepts whole hours or zero to disable parked retries', () => {
    const swarm = SECTION_SCHEMAS.swarm;
    assert.equal(swarm.parse({ parkedRetryHours: 0 }).parkedRetryHours, 0);
    for (const parkedRetryHours of [-1, 0.5, '6', 721]) {
      assert.equal(swarm.safeParse({ parkedRetryHours }).success, false);
    }
  });

  it('checks fallback model controls before trimming', () => {
    for (const spec of ['codex:foo\n', 'codex:\tfoo', 'codex:foo\r']) {
      assert.equal(
        SECTION_SCHEMAS.swarm.safeParse({ fallbacks: [spec] }).success,
        false
      );
    }
  });

  it('takes Grok command rules without allowing mode overrides', () => {
    const parse = SECTION_SCHEMAS.providers;
    const allowRules = ['Bash(cargo test)', 'Bash(make check *)'];
    assert.deepEqual(
      parse.parse({ grok: { allowRules } }).grok.allowRules,
      allowRules
    );
    for (const rule of [
      '',
      'Bash',
      'Edit',
      'Bash(foo\nbar)',
      '--always-approve',
    ]) {
      assert.equal(
        parse.safeParse({ grok: { allowRules: [rule] } }).success,
        false
      );
    }
    for (const flag of [
      '--always-approve',
      '--yolo',
      '--dangerously-skip-permissions',
      '--permission-mode=bypassPermissions',
    ]) {
      assert.equal(
        parse.safeParse({ grok: { extraArgs: [flag] } }).success,
        false
      );
    }
  });

  it('has the documented defaults', () => {
    const settings = defaultSettings();
    assert.deepEqual(SETTINGS_SECTIONS, [
      'instance',
      'orchestrator',
      'swarm',
      'providers',
      'messaging',
      'dashboard',
      'executor',
      'gitPolicy',
      'mergeQueue',
      'landing',
      'security',
      'janitor',
      'runners',
      'updates',
      'cluster',
      'requests',
    ]);
    assert.deepEqual(settings.landing, {
      minApprovals: 1,
      countOwnApprovals: false,
      orchestratorApproves: false,
    });
    assert.deepEqual(settings.updates, {
      advisories: true,
      cluster: { auto: 'off', window: '00:00-00:00' },
    });
    assert.deepEqual(settings.instance, {
      name: 'vespiary',
      publicUrl: null,
      timezone: 'UTC',
      issueBase: null,
    });
    assert.deepEqual(settings.orchestrator, {
      provider: 'claude',
      model: null,
      account: null,
      mode: 'tmux',
      enabled: true,
      promptAppend: '',
      statusLine: true,
      console: {
        resizeToFitViewer: true,
        defaultSize: { columns: 160, rows: 50 },
      },
      guard: {
        nudgeAfterIdleSec: 300,
        nudgeCooldownSec: 900,
        restartAfterIdleSec: 2100,
        restartMinIntervalSec: 3600,
        heartbeatAfterMin: [30, 60, 120, 240],
        usageLimitAlert: true,
      },
      instances: [],
      routing: 'least-loaded',
    });
    assert.deepEqual(settings.providers.codex.preferredModels, []);
    assert.deepEqual(settings.swarm, {
      spawn: {
        enabled: true,
        requireApproval: true,
        parkOnFailure: false,
        maxPerJob: 5,
        maxDepth: 3,
        maxPerProject: 100,
        perMinute: 10,
      },
      fallbacks: [],
      provider: 'codex',
      model: null,
      maxConcurrentJobs: 3,
      memoryTokens: 1500,
      memory: {
        maxTotal: '75%',
        reserveForHost: '10%',
        auto: true,
        pressureAvg10: 5,
        loadPerCpu: 1.5,
      },
      memoryEmbeddingModel: 'nomic-embed-text:v1.5',
      memorySuggestionModels: {},
      maxAttempts: 3,
      defaultMode: 'rw',
      jobTimeoutMin: 240,
      stallTimeoutMin: 45,
      parkedRetryHours: 6,
      review: {
        paused: false,
        enabled: true,
        provider: null,
        autoExtend: true,
        autoExtendRounds: 3,
        maxTotalRounds: 12,
        maxRounds: 7,
        convergence: 'converge',
        autoShipWhenTriaged: false,
        autoCleanUp: true,
        softLimit: 4,
      },
    });
    assert.equal(settings.providers.claude.command, 'claude');
    assert.equal(settings.providers.claude.permissionMode, 'auto');
    assert.equal(settings.providers.codex.sandbox, 'workspace-write');
    assert.equal(settings.providers.codex.networkAccess, true);
    assert.deepEqual(settings.requests.standingAnswers, []);
    assert.deepEqual(settings.providers.grok.allowRules, []);
    assert.equal(settings.providers.grok.via, 'auto');
    assert.equal(settings.providers.perplexity.model, 'sonar-pro');
    assert.deepEqual(settings.messaging.channels, []);
    assert.deepEqual(settings.messaging.progress, {
      level: 'attention',
      dailyBrief: '11:00',
    });
    assert.deepEqual(settings.messaging.approvals, {
      timeoutSec: 600,
      inDm: true,
      reactions: true,
    });
    assert.equal(settings.messaging.attachments.maxBytes, 15_728_640);
    assert.ok(settings.messaging.attachments.types.includes('opus'));
    assert.deepEqual(settings.messaging.voice, {
      transcriber: 'none',
      openai: { model: 'whisper-1', baseUrl: null, apiKey: null },
      whisperCpp: { binary: 'whisper-cli', model: null },
    });
    assert.deepEqual(settings.messaging.rateLimit, { perHour: 30 });
    assert.deepEqual(settings.dashboard, {
      rpId: null,
      rpName: 'Vespiary',
      origins: [],
      paneStreamsPerPrincipal: 3,
      paneStreamsTotal: 20,
      sessionTtlHours: 168,
      confirmationMinutes: 10,
    });
    assert.deepEqual(settings.executor, {
      limits: { memoryMax: null, tasksMax: 2048, cpuQuota: null },
      launcher: 'auto',
      gitUser: { name: 'Vespiary', email: null },
      signing: {
        enabled: false,
        socket: '/run/vespiary-signer/sign.sock',
        publicKey: null,
      },
    });
    assert.deepEqual(settings.security, {
      gitHostAllowList: [],
      gate: { enabled: true, extraAsk: [], extraDeny: [] },
    });
    assert.deepEqual(settings.janitor, {
      worktreeIdleHours: [12, 6, 3],
      logRetentionDays: 21,
      nodeFilesRetentionDays: 30,
      eventRetentionDays: 30,
      eventMaxRows: 200_000,
      sampleRetentionDays: 7,
      auditRetentionDays: 365,
      memoryUnusedDays: 90,
      diskPressurePct: 75,
      diskCriticalPct: 90,
      minFreeGb: 5,
      docker: { enabled: false, buildCacheMaxGb: 10 },
    });
    assert.deepEqual(settings.runners, {
      manifest: '/etc/vespiary/runners.json',
      pollSec: 10,
      approval: { windowMin: 1440, timeoutSec: 86_400 },
      codex: { enabled: false, manifest: '/etc/vespiary/runners-codex.json' },
      alerts: { downAfterSec: 180, repeatMin: 30 },
    });
    assert.deepEqual(settings.cluster, {
      tunnel: {
        pingSec: 15,
        callTimeoutSec: 15,
        graceSec: 60,
        silenceSec: 45,
        retryMinSec: 2,
        retryMaxSec: 60,
      },
    });
  });

  it('keeps janitor settings saved before memory cleanup valid', () => {
    const saved = { logRetentionDays: 5, auditRetentionDays: 30 };
    const parsed = SECTION_SCHEMAS.janitor.parse(saved);
    assert.equal(parsed.logRetentionDays, 5);
    assert.equal(parsed.auditRetentionDays, 30);
    assert.equal(parsed.memoryUnusedDays, 90);
  });

  it('bounds the tunnel timings and keeps the backoff in order', () => {
    assert.equal(tunnel({ pingSec: 20, retryMaxSec: 600 }), true);
    assert.equal(tunnel({ pingSec: 4 }), false, 'pings flood the primary');
    assert.equal(
      tunnel({ pingSec: 21 }),
      false,
      'older satellites drop a tunnel after 45 s without a ping'
    );
    assert.equal(tunnel({ silenceSec: 10 }), false);
    assert.equal(tunnel({ callTimeoutSec: 1.5 }), false, 'whole seconds');
    assert.equal(tunnel({ graceSec: 0 }), true, 'no waiting for a reconnect');
    assert.equal(tunnel({ retryMinSec: 30, retryMaxSec: 20 }), false);
    assert.equal(
      tunnel({ maxFrameBytes: 1 }),
      false,
      'frame limits stay fixed'
    );
  });

  it('wants an absolute runners manifest path', () => {
    assert.equal(
      SECTION_SCHEMAS.runners.safeParse({ manifest: 'runners.json' }).success,
      false
    );
    assert.equal(
      SECTION_SCHEMAS.runners.safeParse({
        codex: { manifest: 'runners-codex.json' },
      }).success,
      false
    );
  });

  it('keeps experimental Codex runners off unless turned on', () => {
    const parsed = SECTION_SCHEMAS.runners.parse({ codex: { enabled: true } });

    assert.equal(parsed.codex.enabled, true);
    assert.equal(SECTION_SCHEMAS.runners.parse({}).codex.enabled, false);
  });

  it('rejects unknown keys and bad values', () => {
    assert.equal(
      SECTION_SCHEMAS.swarm.safeParse({ maxJobs: 3 }).success,
      false
    );
    assert.equal(
      SECTION_SCHEMAS.executor.safeParse({ signing: { enabled: true } })
        .success,
      false
    );
    assert.equal(
      SECTION_SCHEMAS.janitor.safeParse({
        diskPressurePct: 90,
        diskCriticalPct: 80,
      }).success,
      false
    );
    assert.equal(
      SECTION_SCHEMAS.instance.safeParse({
        issueBase: 'http://x.example/issues/',
      }).success,
      false
    );
    assert.equal(
      SECTION_SCHEMAS.swarm.safeParse({ provider: 'gpt' }).success,
      false
    );
    assert.equal(
      SECTION_SCHEMAS.instance.safeParse({ timezone: 'Mars/Base' }).success,
      false
    );
    assert.equal(
      SECTION_SCHEMAS.dashboard.safeParse({
        origins: ['https://x.example/path'],
      }).success,
      false
    );
    assert.equal(
      SECTION_SCHEMAS.dashboard.safeParse({ origins: ['https://x.example'] })
        .success,
      true
    );
    assert.equal(
      SECTION_SCHEMAS.messaging.safeParse({ progress: { dailyBrief: '25:00' } })
        .success,
      false
    );
    const duplicate = [
      { id: 'a', platform: 'telegram' },
      { id: 'a', platform: 'slack' },
    ];
    assert.equal(
      SECTION_SCHEMAS.messaging.safeParse({ channels: duplicate }).success,
      false
    );
  });

  it('merge-patches objects and replaces arrays', () => {
    const base = { a: { b: 1, c: [1, 2] }, d: 'x' };
    assert.deepEqual(mergePatch(base, { a: { c: [3] }, d: null }), {
      a: { b: 1, c: [3] },
      d: null,
    });
    assert.deepEqual(base, { a: { b: 1, c: [1, 2] }, d: 'x' });
    assert.deepEqual(
      mergePatch(base, JSON.parse('{"__proto__": {"polluted": true}}')),
      base
    );
    assert.equal(/** @type {any} */ ({}).polluted, undefined);
  });

  it('lists secret-bearing paths', () => {
    const messaging = {
      channels: [{ id: 'tg', secrets: { botToken: 'x' } }, { id: 'wa' }],
      voice: { openai: { apiKey: 'k' } },
    };
    assert.deepEqual(secretPaths('messaging', messaging), [
      ['channels', 0, 'secrets', 'botToken'],
      ['voice', 'openai', 'apiKey'],
    ]);
    assert.deepEqual(secretPaths('swarm', { maxAttempts: 1 }), []);
  });
});
