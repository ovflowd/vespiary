import assert from 'node:assert/strict';
import { link, mkdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { it } from 'node:test';

import { accountHome } from '#providers/accounts.mjs';
import { parseQuota } from '#providers/usage-probe.mjs';
import { createServices } from '#services/index.mjs';
import { openStore } from '#store/index.mjs';
import { createTestServices } from '#test/services.mjs';

import { createUsageRefresh } from '../usage-refresh.mjs';
import { peakPercent } from '../usage-windows.mjs';

it('reads private Codex usage on schedule and immediately excludes a full account', async () => {
  await using t = await createTestServices();
  const { accounts, usageRefresh, settings } = t.services;
  const account = await accounts.create({
    provider: 'codex',
    label: 'login',
    authKind: 'cli_login',
  });
  const home = accountHome(t.paths.home, account.id);
  await mkdir(home, { recursive: true, mode: 0o700 });
  await writeFile(
    join(home, 'auth.json'),
    JSON.stringify({ tokens: { access_token: 'private', account_id: 'team' } })
  );
  const reset = t.clock.now() + 3600000;
  let calls = 0;
  /** @type {typeof fetch} */
  const request = async (url, options) => {
    calls++;
    assert.equal(String(url), 'https://chatgpt.com/backend-api/wham/usage');
    const headers = new Headers(options?.headers);
    assert.equal(headers.get('Authorization'), 'Bearer private');
    assert.equal(headers.get('ChatGPT-Account-Id'), 'team');
    return Response.json({
      rate_limit: {
        primary_window: {
          used_percent: calls === 1 ? 100 : 10,
          limit_window_seconds: 18000,
          reset_at: (calls > 2 ? reset + 3600000 : reset) / 1000,
        },
      },
    });
  };
  await usageRefresh.tick(request);
  await usageRefresh.tick(request);
  assert.equal(calls, 1);
  const current = await accounts.get(account.id);
  assert.equal(current.lastUsedAt, null);
  assert.equal(current.cooldownUntil, reset);
  const free = await accounts.candidates('codex');
  assert.deepEqual(free, []);
  t.clock.advance(600000);
  await usageRefresh.tick(request);
  assert.equal(calls, 2);
  const stillFull = await accounts.get(account.id);
  assert.equal(stillFull.cooldownUntil, reset);
  t.clock.set(reset);
  await usageRefresh.tick(request);
  const recovered = await accounts.get(account.id);
  assert.equal(recovered.cooldownUntil, null);
  await settings.update('swarm', { usageRefreshMin: 0 });
  t.clock.advance(600000);
  await usageRefresh.tick(request);
  assert.equal(calls, 3);
  await assert.rejects(settings.update('swarm', { usageRefreshMin: 61 }));
});

it('preserves observations through rate limits, honors Retry-After and skips passive accounts', async () => {
  await using t = await createTestServices();
  const { accounts, usageRefresh, usageWindows } = t.services;
  const account = await accounts.create({
    provider: 'claude',
    label: 'one',
    authKind: 'oauth_token',
    secret: 'private',
  });
  await accounts.create({
    provider: 'perplexity',
    label: 'other',
    authKind: 'api_key',
    secret: 'private',
  });
  await accounts.create({
    provider: 'claude',
    label: 'off',
    authKind: 'cli_login',
    enabled: false,
  });
  let calls = 0;
  const request = async () => {
    calls++;
    if (calls === 2) {
      return new Response('private', {
        status: 429,
        headers: { 'retry-after': '900' },
      });
    }
    return Response.json({
      seven_day: {
        utilization: 92,
        resets_at: new Date(t.clock.now() + 3600000).toISOString(),
      },
    });
  };
  const first = await usageRefresh.refresh(undefined, 0, request);
  assert.deepEqual(first.results.map(row => row.status).toSorted(), [
    'disabled',
    'refreshed',
    'unsupported',
  ]);
  const observed = t.clock.now();
  t.clock.advance(60000);
  const failed = await usageRefresh.refresh(account.id, 0, request);
  assert.match(failed.results[0].error ?? '', /429/);
  assert.ok(!JSON.stringify(failed).includes('private'));
  t.clock.advance(600000);
  const retry = await usageRefresh.refresh(account.id, 0, request);
  assert.equal(retry.results[0].status, 'backoff');
  const prior = await usageWindows.get({
    provider: 'claude',
    accountId: account.id,
  });
  assert.equal(prior?.windows[0].observedAt, observed);
  assert.equal(prior?.windows[0].usedPercent, 92);
  t.clock.advance(300000);
  await usageRefresh.refresh(account.id, 0, request);
  assert.equal(calls, 3);
  assert.equal(usageRefresh.status(account, 10).error, undefined);
});

it('converts only finite Copilot premium quotas', () => {
  const snapshot = {
    quota_reset_date: '2027-01-01',
    quota_snapshots: {
      premium_interactions: { unlimited: false, percent_remaining: 22 },
    },
  };
  assert.equal(
    parseQuota('copilot', snapshot, Date.UTC(2026, 11, 15))[0].usedPercent,
    78
  );
  snapshot.quota_snapshots.premium_interactions.unlimited = true;
  assert.deepEqual(parseQuota('copilot', snapshot, Date.UTC(2026, 11, 15)), []);
});

it('uses the personal Grok login and preserves monthly resets beyond eight days', async () => {
  await using t = await createTestServices();
  const { accounts, usageRefresh, usageWindows } = t.services;
  const account = await accounts.create({
    provider: 'grok',
    label: 'personal',
    authKind: 'cli_login',
  });
  const home = accountHome(t.paths.home, account.id);
  await mkdir(home, { recursive: true, mode: 0o700 });
  await writeFile(
    join(home, 'auth.json'),
    JSON.stringify({
      'https://auth.x.ai::b1a00492-073a-47ea-816f-4c329264a828': {
        key: 'private',
        auth_mode: 'oidc',
        user_id: 'me',
      },
    })
  );
  const end = t.clock.now() + 20 * 86400000;
  await usageRefresh.refresh(account.id, 0, async (url, options) => {
    assert.equal(
      String(url),
      'https://cli-chat-proxy.grok.com/v1/billing?format=credits'
    );
    assert.equal(new Headers(options?.headers).get('x-userid'), 'me');
    return Response.json({
      config: {
        creditUsagePercent: 87,
        currentPeriod: {
          type: 'USAGE_PERIOD_TYPE_MONTHLY',
          end: new Date(end).toISOString(),
        },
      },
    });
  });
  const saved = await usageWindows.get({
    provider: 'grok',
    accountId: account.id,
  });
  assert.equal(saved?.windows[0].resetsAt, end);
  assert.equal(saved?.windows[0].kind, 'monthly');
});

/**
 * @param {string} provider - Provider name
 * @param {number} reset - Reset in milliseconds
 * @param {number} [used] - Percentage used
 */
const quota = (provider, reset, used = 100) => {
  const date = new Date(reset).toISOString();
  switch (provider) {
    case 'codex':
      return {
        rate_limit: {
          primary_window: {
            used_percent: used,
            limit_window_seconds: 604800,
            reset_at: reset / 1000,
          },
        },
      };
    case 'grok':
      return {
        config: {
          creditUsagePercent: used,
          currentPeriod: { type: 'USAGE_PERIOD_TYPE_WEEKLY', end: date },
        },
      };
    case 'copilot':
      return {
        quota_reset_date: date,
        quota_snapshots: {
          premium_interactions: {
            unlimited: false,
            percent_remaining: 100 - used,
          },
        },
      };
    default:
      return { seven_day: { utilization: used, resets_at: date } };
  }
};

/**
 * @param {string} provider - Provider name
 * @param {string} user - Subscription identity
 */
const login = (provider, user) => {
  switch (provider) {
    case 'codex':
      return { tokens: { account_id: user, access_token: 'private' } };
    case 'claude':
      return { claudeAiOauth: { accountId: user, accessToken: 'private' } };
    case 'grok':
      return {
        'https://auth.x.ai::b1a00492-073a-47ea-816f-4c329264a828': {
          key: 'private',
          auth_mode: 'oidc',
          user_id: user,
        },
      };
    default:
      return {
        loggedInUsers: [{ host: 'https://github.com', login: user }],
        authTokens: {
          [`https://github.com:${user}:github`]: { token: 'private' },
        },
      };
  }
};

for (const provider of /** @type {const} */ ([
  'claude',
  'codex',
  'grok',
  'copilot',
])) {
  it(`rejects expired and unbounded ${provider} resets`, () => {
    const now = Date.UTC(2026, 0, 1);
    for (const reset of [now - 1000, now, now + 365 * 86400000]) {
      assert.deepEqual(parseQuota(provider, quota(provider, reset), now), []);
    }
  });
  it(`checks the ${provider} login and discards a replaced subscription's response and backoff`, async () => {
    await using t = await createTestServices();
    const { accounts, usageRefresh, usageWindows } = t.services;
    const { id } = await accounts.create({
      provider,
      label: 'login',
      authKind: 'cli_login',
    });
    const home = accountHome(t.paths.home, id);
    await mkdir(home, { recursive: true, mode: 0o700 });
    const files = {
      claude: '.credentials.json',
      copilot: 'config.json',
      codex: 'auth.json',
      grok: 'auth.json',
    };
    const path = join(home, files[provider]);
    const replace = async (/** @type {string} */ user) => {
      await writeFile(`${path}.new`, JSON.stringify(login(provider, user)));
      await rename(`${path}.new`, path);
    };
    await replace('old');
    await link(path, `${path}.link`);
    let calls = 0;
    const request = async () => {
      calls++;
      if (calls === 1) {
        await replace('new');
      }
      if (calls === 2) {
        return new Response(null, {
          status: 429,
          headers: { 'retry-after': '900' },
        });
      }
      return Response.json(quota(provider, t.clock.now() + 3600000));
    };
    await usageRefresh.refresh(id, 0, request);
    assert.equal(calls, 0);
    await replace('first');
    const changed = await usageRefresh.refresh(id, 0, request);
    assert.equal(changed.results[0].status, 'skipped');
    const record = await usageWindows.get({ provider, accountId: id });
    assert.equal(record, null);
    const failed = await usageRefresh.refresh(id, 0, request);
    assert.equal(failed.results[0].status, 'failed');
    const cooling = await usageRefresh.refresh(id, 0, request);
    assert.equal(cooling.results[0].status, 'backoff');
    await replace('third');
    const fresh = await usageRefresh.refresh(id, 0, request);
    assert.equal(fresh.results[0].status, 'refreshed');
    assert.equal(calls, 3);
  });
}

it('keeps a full weekly observation and cooldown after an expired 5% response', async () => {
  await using t = await createTestServices();
  const { accounts, usageRefresh, usageWindows } = t.services;
  const provider = 'claude';
  const { id } = await accounts.create({
    provider,
    label: 'one',
    authKind: 'oauth_token',
    secret: 'private',
  });
  const reset = t.clock.now() + 3600000;
  await usageRefresh.refresh(id, 0, async () =>
    Response.json(quota(provider, reset))
  );
  t.clock.advance(60000);
  await usageRefresh.refresh(id, 0, async () =>
    Response.json(quota(provider, t.clock.now() - 1000, 5))
  );
  const account = await accounts.get(id);
  assert.equal(account.cooldownUntil, reset);
  const record = await usageWindows.get({ provider, accountId: id });
  assert.equal(peakPercent(record?.windows ?? [], t.clock.now()), 100);
  assert.equal(peakPercent(record?.windows ?? [], reset), null);
});

it('preserves independent and equal cooldowns when the probe clears', async () => {
  await using t = await createTestServices();
  t.clock.set(1000000);
  const { accounts } = t.services;
  const { id } = await accounts.create({
    provider: 'claude',
    label: 'one',
    authKind: 'cli_login',
  });
  const deadline = async (/** @type {number|null} */ expected) => {
    const account = await accounts.get(id);
    assert.equal(account.cooldownUntil, expected);
  };
  await accounts.setCooldown(id, { until: 6000000, error: 'limit' });
  await accounts.setCooldown(id, { until: 9000000, source: 'probe' });
  await deadline(9000000);
  await accounts.setCooldown(id, { until: null, source: 'probe' });
  await deadline(6000000);
  await accounts.setCooldown(id, { until: 6000000, source: 'probe' });
  await accounts.setCooldown(id, { until: 6000000, source: 'manual' });
  await accounts.setCooldown(id, { until: null, source: 'probe' });
  await accounts.setCooldown(id, { until: null, source: 'execution' });
  await deadline(6000000);
  await accounts.setCooldown(id, { until: null, source: 'manual' });
  await deadline(null);
});

it('shares a credential across 100 refreshes and persists 429 backoff across instances', async () => {
  await using t = await createTestServices();
  const { accounts, usageRefresh } = t.services;
  const second = createUsageRefresh(usageRefresh.deps, t.services);
  /** @type {string[]} */
  const ids = [];
  for (const label of ['one', 'two']) {
    const account = await accounts.create({
      provider: 'claude',
      label,
      authKind: 'oauth_token',
      secret: 'shared',
    });
    ids.push(account.id);
  }
  let calls = 0;
  const request = async () => {
    calls++;
    return new Response(null, {
      status: 429,
      headers: { 'retry-after': '900' },
    });
  };
  await Promise.all(
    Array.from({ length: 100 }, (_, i) =>
      usageRefresh.refresh(ids[i % 2], 0, request)
    )
  );
  assert.equal(calls, 1);
  t.clock.advance(899999);
  const cached = await second.refresh(ids[1], 0, request);
  assert.equal(cached.results[0].status, 'backoff');
  assert.equal(calls, 1);
  t.clock.advance(1);
  await second.refresh(ids[0], 0, request);
  assert.equal(calls, 2);
});

it('bounds concurrent calls across credentials and daemons for one provider', async () => {
  await using t = await createTestServices();
  const { accounts, usageRefresh } = t.services;
  const second = createUsageRefresh(usageRefresh.deps, t.services);
  /** @type {string[]} */
  const ids = [];
  for (const label of ['one', 'two', 'three']) {
    const account = await accounts.create({
      provider: 'claude',
      label,
      authKind: 'oauth_token',
      secret: label,
    });
    ids.push(account.id);
  }
  const gate = Promise.withResolvers();
  const started = Promise.withResolvers();
  let calls = 0;
  const request = async () => {
    if (++calls === 2) {
      started.resolve(undefined);
    }
    await gate.promise;
    return Response.json(quota('claude', t.clock.now() + 3600000));
  };
  const running = ids
    .slice(0, 2)
    .map(id => usageRefresh.refresh(id, 0, request));
  await started.promise;
  const blocked = await second.refresh(ids[2], 0, async () => {
    calls++;
    return new Response(null, { status: 429 });
  });
  gate.resolve(undefined);
  await Promise.all(running);
  assert.equal(blocked.results[0].status, 'backoff');
  assert.equal(calls, 2);
});

it('keeps overlapping weekly limits distinct until each reset', async () => {
  await using t = await createTestServices();
  const { accounts, usageRefresh } = t.services;
  t.clock.set(1000000);
  const provider = 'claude';
  const shared = /** @type {const} */ ({
    provider: 'claude',
    authKind: 'oauth_token',
    secret: 'same',
  });
  const first = await accounts.create({ ...shared, label: 'first' });
  const second = await accounts.create({ ...shared, label: 'second' });
  await accounts.setCooldown(second.id, { until: 6000000, error: 'limit' });
  let calls = 0;
  const request = async () => {
    calls++;
    return Response.json(
      calls === 1 ? quota(provider, 9000000) : quota(provider, 10000000, 5)
    );
  };
  await usageRefresh.refresh(first.id, 0, request);
  t.clock.advance(29999);
  const recent = await usageRefresh.refresh(second.id, 0, request);
  assert.equal(recent.results[0].status, 'recent');
  const full = await accounts.get(second.id);
  assert.equal(full.cooldownUntil, 9000000);
  assert.equal(calls, 1);
  t.clock.advance(1);
  const overlap = await usageRefresh.refresh(second.id, 0, request);
  assert.deepEqual(
    overlap.results[0].windows?.map(w => w.usedPercent),
    [100, 5]
  );
  const limited = await accounts.get(second.id);
  assert.equal(limited.cooldownUntil, 9000000);
  t.clock.set(9000000);
  const after = await usageRefresh.refresh(second.id, 0, request);
  assert.deepEqual(
    after.results[0].windows?.map(w => w.usedPercent),
    [5]
  );
  const free = await accounts.get(second.id);
  assert.equal(free.cooldownUntil, null);
  assert.equal(calls, 3);
});

for (const order of [0, 1]) {
  it(`shares the full reading from label ${order + 1} across SQLite connections and restarts`, async () => {
    await using t = await createTestServices();
    const { accounts, usageRefresh, usageWindows } = t.services;
    const shared = /** @type {const} */ ({
      provider: 'claude',
      authKind: 'oauth_token',
      secret: 'shared',
    });
    const first = await accounts.create({ ...shared, label: 'first' });
    const second = await accounts.create({ ...shared, label: 'second' });
    const ids = [first.id, second.id];
    const observedAt = t.clock.now();
    const reset = observedAt + 120000;
    let calls = 0;
    const request = async () => {
      calls++;
      if (calls === 3) {
        return order === 0
          ? new Response(null, { status: 503 })
          : Response.json(quota('claude', t.clock.now(), 5));
      }
      return Response.json(quota('claude', reset, calls === 1 ? 100 : 5));
    };
    const fresh = await usageRefresh.refresh(ids[order], 0, request);
    assert.equal(fresh.results[0].status, 'refreshed');
    for (const accountId of ids) {
      const account = await accounts.get(accountId);
      assert.equal(account.cooldownUntil, reset);
      const record = await usageWindows.get({ provider: 'claude', accountId });
      assert.equal(record?.windows[0].usedPercent, 100);
      assert.equal(record?.windows[0].observedAt, observedAt);
    }

    assert.ok(t.storePath);
    const path = t.storePath;
    /**
     * @param {number} interval - Scheduled minutes
     * @param {string} [status] - Expected outcome
     */
    const reopen = async (interval, status = 'recent') => {
      const store = openStore({ driver: 'sqlite', path });
      try {
        const services = createServices({
          ...usageRefresh.deps,
          paths: t.paths,
          store,
        });
        const result = await services.usageRefresh.refresh(
          ids[1 - order],
          interval,
          request
        );
        assert.equal(result.results[0].status, status);
        return result.results[0].windows;
      } finally {
        await store.close();
      }
    };
    t.clock.advance(1000);
    const recent = await reopen(0);
    assert.deepEqual(recent, fresh.results[0].windows);
    t.clock.advance(29000);
    const lower = await reopen(0, 'refreshed');
    assert.deepEqual(lower, recent);
    t.clock.advance(30000);
    const failed = await reopen(0, 'failed');
    assert.deepEqual(failed, recent);
    const third = await accounts.create({ ...shared, label: 'new' });
    assert.equal(third.cooldownUntil, reset);
    const restored = await accounts.get(third.id);
    assert.equal(restored.cooldownUntil, reset);
    const record = await usageWindows.get({
      provider: 'claude',
      accountId: third.id,
    });
    assert.deepEqual(record?.windows, recent);
    await accounts.update(third.id, { secret: 'other' });
    const attached = await accounts.update(third.id, { secret: shared.secret });
    assert.equal(attached.cooldownUntil, reset);
    const cached = await reopen(10, 'backoff');
    assert.deepEqual(cached, recent);
    t.clock.set(reset);
    const expired = await reopen(10, 'backoff');
    assert.deepEqual(expired, []);
    const candidates = await accounts.candidates('claude');
    assert.equal(candidates.length, 3);
    const late = await accounts.create({ ...shared, label: 'late' });
    assert.equal(late.cooldownUntil, null);
    assert.equal(calls, 3);
  });
}

it('keeps both weekly periods across a passive session and cached refresh', async () => {
  await using t = await createTestServices();
  const { accounts, usageWindows, usageRefresh } = t.services;
  const provider = 'claude';
  const { id } = await accounts.create({
    provider,
    label: 'main',
    authKind: 'oauth_token',
    secret: 'same',
  });
  const source = { provider, accountId: id };
  const observedAt = t.clock.now();
  const reset = observedAt + 3600000;
  const weekly = {
    kind: 'weekly',
    usedPercent: 100,
    observedAt,
    resetsAt: reset,
    windowMinutes: null,
  };
  await usageWindows.record({ ...source, windows: [weekly] });
  const next = observedAt + 7200000;
  const request = async () => Response.json(quota(provider, next, 5));
  const first = await usageRefresh.refresh(id, 0, request);
  assert.equal(first.results[0].status, 'refreshed');
  t.clock.advance(1000);
  await usageWindows.record({
    ...source,
    windows: [
      {
        ...weekly,
        kind: 'session',
        usedPercent: 10,
        observedAt: t.clock.now(),
      },
    ],
  });
  const cached = await usageRefresh.refresh(id, 0, request);
  assert.equal(cached.results[0].status, 'recent');
  const saved = await usageWindows.get(source);
  assert.deepEqual(
    saved?.windows.map(w => [w.kind, w.usedPercent, w.resetsAt]),
    [
      ['session', 10, reset],
      ['weekly', 100, reset],
      ['weekly', 5, next],
    ]
  );
  const account = await accounts.get(id);
  assert.equal(account.cooldownUntil, reset);
  const blocked = await accounts.candidates(provider);
  assert.deepEqual(blocked, []);
  t.clock.set(reset);
  const free = await accounts.candidates(provider);
  assert.equal(free[0]?.id, id);
});

it('expires a full period through 1000 minute-by-minute reset shifts and a restart', async () => {
  await using t = await createTestServices();
  const provider = 'claude';
  const { id } = await t.services.accounts.create({
    provider,
    label: 'main',
    authKind: 'oauth_token',
    secret: 'same',
  });
  const reset = t.clock.now() + 3600000;
  const request = async () =>
    Response.json(quota(provider, t.clock.now() + 3600000, 5));
  let services = t.services;
  const initial = await services.usageRefresh.refresh(id, 0, async () =>
    Response.json(quota(provider, reset))
  );
  assert.equal(initial.results[0].status, 'refreshed');
  assert.ok(t.storePath);
  const store = openStore({ driver: 'sqlite', path: t.storePath });
  try {
    for (let minute = 1; minute <= 1000; minute++) {
      t.clock.advance(60000);
      if (minute === 4) {
        services = createServices({
          ...t.services.usageRefresh.deps,
          paths: t.paths,
          store,
        });
      }
      const result = await services.usageRefresh.refresh(id, 0, request);
      assert.equal(result.results[0].status, 'refreshed');
      if ([1, 5, 6, 59, 60, 120, 1000].includes(minute)) {
        const account = await services.accounts.get(id);
        assert.equal(
          account.cooldownUntil,
          minute < 60 ? reset : null,
          String(minute)
        );
        const candidates = await services.accounts.candidates(provider);
        assert.equal(candidates.length, minute < 60 ? 0 : 1);
        assert.equal(
          result.results[0].windows?.[0].usedPercent,
          minute < 60 ? 100 : 5
        );
      }
    }
  } finally {
    await store.close();
  }
});

it('keeps the weekly reset through a full passive report without a reset', async () => {
  await using t = await createTestServices();
  const { accounts, usageRefresh, usageWindows } = t.services;
  const provider = 'claude';
  const { id } = await accounts.create({
    provider,
    label: 'main',
    authKind: 'oauth_token',
    secret: 'private',
  });
  const start = t.clock.now();
  const reset = start + 3600000;
  const request = async () => Response.json(quota(provider, reset));
  await usageRefresh.refresh(id, 0, request);
  t.clock.advance(600000);
  await usageWindows.record({
    provider,
    accountId: id,
    windows: [
      {
        kind: 'weekly',
        usedPercent: 100,
        resetsAt: null,
        observedAt: t.clock.now(),
        windowMinutes: 10080,
      },
    ],
  });
  await usageRefresh.refresh(id, 0, request);
  const current = await accounts.get(id);
  assert.equal(current.cooldownUntil, reset);
  t.clock.set(start + 7200000);
  await usageRefresh.refresh(id, 0, async () =>
    Response.json(quota(provider, t.clock.now() + 3600000, 5))
  );
  const free = await accounts.candidates(provider);
  assert.equal(free[0]?.id, id);
});

it('drops only the replaced Codex subscription limit across atomic login changes', async () => {
  await using t = await createTestServices();
  const { accounts, usageRefresh, usageWindows } = t.services;
  const provider = 'codex';
  const { id } = await accounts.create({
    provider,
    label: 'main',
    authKind: 'cli_login',
  });
  const home = accountHome(t.paths.home, id);
  await mkdir(home, { recursive: true, mode: 0o700 });
  const reset = t.clock.now() + 3600000;
  const refresh = async (
    /** @type {string} */ user,
    /** @type {number} */ used
  ) => {
    await writeFile(join(home, 'new'), JSON.stringify(login(provider, user)));
    await rename(join(home, 'new'), join(home, 'auth.json'));
    const result = await usageRefresh.refresh(id, 0, async () =>
      Response.json(quota(provider, reset, used))
    );
    assert.equal(result.results[0].status, 'refreshed');
  };
  await refresh('first', 100);
  await refresh('first', 5);
  const full = await accounts.get(id);
  assert.equal(full.cooldownUntil, reset);
  const source = { provider, accountId: id };
  await usageWindows.record({ ...source, windows: [] });
  const execution = t.clock.now() + 1800000;
  await accounts.setCooldown(id, { until: execution, error: 'job quota' });
  await refresh('second', 5);
  const current = await accounts.get(id);
  assert.equal(current.cooldownUntil, execution);
  const record = await usageWindows.get(source);
  assert.equal(peakPercent(record?.windows ?? [], t.clock.now()), 5);
  t.clock.set(execution);
  const free = await accounts.candidates(provider);
  assert.equal(free[0]?.id, id);
});
