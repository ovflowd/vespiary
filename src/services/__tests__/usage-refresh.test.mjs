import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { it } from 'node:test';

import { accountHome } from '#providers/accounts.mjs';
import { parseQuota } from '#providers/usage-probe.mjs';
import { createTestServices } from '#test/services.mjs';

it('reads private Codex usage on schedule and immediately excludes a full account', async () => {
  await using t = await createTestServices();
  const { accounts, usageRefresh, settings } = t.services;
  const account = await accounts.create({
    provider: 'codex',
    label: 'login',
    authKind: 'cli_login',
  });
  const home = accountHome(t.paths.home, account.id);
  await mkdir(home, { recursive: true });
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
          reset_at: reset / 1000,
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
  const recovered = await accounts.get(account.id);
  assert.equal(recovered.cooldownUntil, null);
  await settings.update('swarm', { usageRefreshMin: 0 });
  t.clock.advance(600000);
  await usageRefresh.tick(request);
  assert.equal(calls, 2);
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
  assert.equal(parseQuota('copilot', snapshot)[0].usedPercent, 78);
  snapshot.quota_snapshots.premium_interactions.unlimited = true;
  assert.deepEqual(parseQuota('copilot', snapshot), []);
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
  await mkdir(home, { recursive: true });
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
