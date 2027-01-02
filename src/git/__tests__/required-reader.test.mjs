import assert from 'node:assert/strict';
import { it } from 'node:test';

import { appKey } from '#test/app-key.mjs';
import { createFakeHost } from '#test/fake-git-host.mjs';
import { createTestServices } from '#test/services.mjs';

import { transient } from '../queue/retry.mjs';
import { requiredContexts } from '../required-ci.mjs';
import { grantChecks, requiredCheckReader } from '../required-reader.mjs';

/** @import {Observation} from '../required-ci.mjs' */
/** @import {ModuleContext} from '#src/types.d.ts' */

const api = 'https://api.github.com';
const repo = `${api}/repos/acme/web`;
const sha = 'a'.repeat(40);

it('reads the required checks with a GitHub App that has no connection', async tcase => {
  await using t = await createTestServices();
  const { projects, git } = t.services;
  const project = await projects.create({
    name: 'web',
    sourceKind: 'git',
    source: 'https://github.com/acme/web.git',
  });
  await git.createAccount({
    label: 'app',
    host: 'github.com',
    hostType: 'github',
    method: 'github-app',
    appId: '1',
    secret: appKey(),
    isDefault: true,
  });
  let status = 200;
  let conclusion = 'success';
  /** @type {unknown} */
  let classic = { checks: [{ context: 'test', app_id: null }] };
  /** @type {unknown} */
  let rules = [];
  let rulesStatus = 200;
  const host = createFakeHost({
    [`GET ${repo}/git/ref/heads/main`]: { body: { object: { sha } } },
    [`GET ${repo}/installation`]: { body: { id: 7 } },
    [`POST ${api}/app/installations/7/access_tokens`]: call => ({
      status: 201,
      // GitHub shows branch protection only to a token that asked for it.
      body: {
        token: call.body.permissions.administration
          ? 'ghs_checks'
          : 'ghs_git_only',
      },
    }),
    [`GET ${repo}/branches/main/protection/required_status_checks`]: call => ({
      status: call.headers.authorization === 'Bearer ghs_checks' ? status : 403,
      body: classic,
    }),
    [`GET ${repo}/rules/branches/main`]: call => {
      const page = Number(new URL(call.url).searchParams.get('page') ?? 1);
      const body = Array.isArray(rules)
        ? rules.slice((page - 1) * 100, page * 100)
        : rules;
      return { status: rulesStatus, body };
    },
    [`GET ${repo}/commits/${sha}/check-runs`]: () => ({
      body: {
        check_runs: [
          { name: 'test', app: { id: 1 }, conclusion },
          { name: 'build', app: { id: 1 }, conclusion: 'failure' },
        ],
      },
    }),
    [`GET ${repo}/commits/${sha}/status`]: { body: { statuses: [] } },
  });
  const ctx = /** @type {ModuleContext} */ (/** @type {unknown} */ (t));
  const ready = await requiredCheckReader(ctx, project, 'main', {
    fetch: host.fetch,
    now: t.clock.now,
  });
  const green = await ready(sha);
  assert.equal(green, true);
  /** @param {string[]} [selected] - Named extra checks
   * @returns {ReturnType<typeof grantChecks>} Preview status */
  const preview = selected =>
    grantChecks(
      ctx,
      project,
      { base: 'main', selected },
      {
        fetch: host.fetch,
        now: t.clock.now,
      }
    );
  const passing = await preview(['test']);
  assert.equal(passing, 'passing');
  const absent = await preview(['absent']);
  assert.equal(absent, 'waiting');
  for (const { name, protectedNames, selected } of [
    {
      name: 'passing protected test and failed selected build',
      protectedNames: ['test'],
      selected: ['build'],
    },
    {
      name: 'missing selected absent before failed selected build',
      protectedNames: ['test'],
      selected: ['absent', 'build'],
    },
    {
      name: 'missing protected absent before failed selected build',
      protectedNames: ['absent'],
      selected: ['build'],
    },
    {
      name: 'missing protected absent before failed protected build',
      protectedNames: ['absent', 'build'],
    },
    {
      name: 'failed protected build before missing protected absent',
      protectedNames: ['build', 'absent'],
    },
  ]) {
    await tcase.test(`reports failure with ${name}`, async () => {
      classic = {
        checks: protectedNames.map(context => ({ context, app_id: null })),
      };
      const state = await preview(selected);
      assert.equal(state, 'failing');
    });
  }
  classic = { checks: [{ context: 'test', app_id: null }] };
  conclusion = 'failure';
  const failing = await preview();
  assert.equal(failing, 'failing');
  conclusion = 'success';

  const rule = {
    type: 'required_status_checks',
    parameters: {
      required_status_checks: [{ context: 'test', integration_id: 1 }],
    },
  };
  status = 404;
  classic = { message: 'Branch not protected' };
  rules = [rule];
  const onlyRules = await ready(sha, true);
  assert.equal(onlyRules, true);
  rules = [];
  const missing = await preview();
  assert.equal(missing, 'missing');
  for (const named of [false, true]) {
    await assert.rejects(
      ready(sha, named),
      /main.*required check.*waitForRequiredCI/
    );
  }
  rules = [rule];
  classic = { message: 'Not Found' };
  const unknown = await preview();
  assert.equal(unknown, 'unknown');
  await assert.rejects(ready(sha), /HTTP 404: Not Found/);
  status = 200;
  classic = { checks: [{ context: 'other', app_id: null }] };
  const missingClassic = await ready(sha);
  assert.equal(missingClassic, false);
  classic = { checks: [{ context: 'test', app_id: 1 }] };
  rules = [
    ...Array.from({ length: 100 }, () => ({ type: 'deletion' })),
    {
      ...rule,
      parameters: {
        required_status_checks: [{ context: 'test', integration_id: 2 }],
      },
    },
  ];
  const wrongApp = await ready(sha);
  assert.equal(wrongApp, false);

  for (rules of [
    {},
    [{}],
    [{ type: rule.type }],
    [
      {
        ...rule,
        parameters: {
          required_status_checks: [{ context: 'test', integration_id: '1' }],
        },
      },
    ],
  ]) {
    await assert.rejects(ready(sha));
  }
  rulesStatus = 404;
  rules = { message: 'Branch not protected' };
  await assert.rejects(ready(sha), /HTTP 404/);
  rulesStatus = 200;
  rules = [rule];
  classic = {};
  await assert.rejects(ready(sha));

  status = 502;
  await assert.rejects(ready(sha), error => {
    assert.match(String(error), /GitHub request failed: HTTP 502/);
    return transient(error);
  });
});

it('reads every required CI page and retries incomplete results', async () => {
  for (const runs of [true, false]) {
    const endpoint = runs ? 'check-runs' : 'status';
    const key = runs ? 'check_runs' : 'statuses';
    const first = Array.from({ length: 100 }, (_, id) => ({
      id,
      name: String(id),
      context: String(id),
      app: { id: 1 },
      conclusion: 'success',
      state: 'success',
    }));
    const last = { ...first[0], id: 100, name: 'test', context: 'test' };
    let second = [last];
    let total = 101;
    /** @type {number[]} */
    const calls = [];
    /** @param {string} path - Repository request
     * @returns {Promise<unknown>} Fake GitHub response */
    const get = async path => {
      if (path.startsWith('branches/')) {
        return { checks: [{ context: 'test', app_id: null }] };
      }
      if (path.startsWith('rules/')) {
        return [];
      }
      if (!path.includes(`/${endpoint}?`)) {
        return { check_runs: [], statuses: [] };
      }
      const page = Number(new URL(path, api).searchParams.get('page') ?? 1);
      calls.push(page);
      return { total_count: total, [key]: page === 1 ? first : second };
    };
    const ready = () => requiredContexts(get, 'main', sha);
    const complete = await ready();
    assert.equal(complete, true);
    assert.deepEqual(calls, [1, 2]);
    const combined = await requiredContexts(get, 'main', sha, {
      named: true,
      selected: ['test', '1'],
    });
    assert.equal(combined, true);
    const missing = await requiredContexts(get, 'main', sha, {
      named: true,
      selected: ['absent'],
    });
    assert.equal(missing, false);
    second = [{ ...last, conclusion: 'failure', state: 'failure' }];
    await assert.rejects(ready(), /Required CI failed: test/);
    total = 102;
    second = [last, last];
    await assert.rejects(ready(), transient);
    total = 101;
    first[0] = last;
    for (second of [[], [last]]) {
      await assert.rejects(ready(), error => {
        assert.match(String(error), /incomplete.*retry/i);
        return transient(error);
      });
    }
    total = 100;
    calls.length = 0;
    const exact = await ready();
    assert.equal(exact, true);
    assert.deepEqual(calls, [1]);
  }
});

it('requires every named check on the exact tip without reading branch protection', async () => {
  const selected = ['test', 'build'];
  const run = { name: 'test', app: { id: 7 }, conclusion: 'success' };
  const checks = { total_count: 1, check_runs: [run] };
  const legacy = {
    total_count: 1,
    statuses: [{ context: 'build', state: 'success' }],
  };
  /** @param {string} path - Exact candidate endpoints
   * @returns {Promise<object>} Fake host response */
  const get = async path => {
    assert.ok(path.startsWith(`commits/${sha}/`));
    return path.includes('/status?') ? legacy : checks;
  };
  const ready = () => requiredContexts(get, 'main', sha, { selected });
  const green = await ready();
  assert.equal(green, true);
  for (const result of ['skipped', 'neutral', 'failure', 'cancelled']) {
    run.conclusion = result;
    const passed = await ready();
    assert.equal(passed, false);
  }
  run.conclusion = 'success';
  checks.total_count = 2;
  await assert.rejects(ready(), /incomplete results/);
  checks.total_count = 1;
  selected.push('missing');
  const missing = await ready();
  assert.equal(missing, false);
});

it('distinguishes absent app-bound checks from pending runs and legacy statuses', async () => {
  const required = { context: 'build', app_id: 7 };
  /** @param {string} path - Repository endpoint
   * @returns {Promise<unknown>} Candidate reports */
  const get = async path => {
    if (path.startsWith('branches/')) {
      return { checks: [required] };
    }
    if (path.startsWith('rules/')) {
      return [];
    }
    return path.includes('/status?')
      ? {
          statuses: [
            { context: 'build', state: 'success' },
            { context: 'docs', state: 'pending' },
          ],
        }
      : {
          check_runs: [
            { name: 'build', app: { id: 8 }, conclusion: 'success' },
            { name: 'lint', app: { id: 7 }, conclusion: null },
          ],
        };
  };
  /** @type {Observation[]} */
  const observations = [];
  const passed = await requiredContexts(get, 'main', sha, {
    named: true,
    selected: ['lint', 'docs', 'test'],
    observe: result => observations.push(result),
  });
  assert.equal(passed, false);
  assert.deepEqual(observations[0].missing, [
    required,
    { context: 'test', app_id: null },
  ]);
});

for (const bound of [false, true]) {
  it(`retains a build report outside current requirements (app-bound ${bound})`, async () => {
    const get = async (/** @type {string} */ path) => {
      if (path.startsWith('branches/')) {
        return { checks: [{ context: 'test', app_id: null }] };
      }
      if (path.startsWith('rules/')) {
        return [];
      }
      if (path.includes('/status?')) {
        return {
          statuses: bound ? [] : [{ context: 'build', state: 'pending' }],
        };
      }
      return {
        check_runs: [
          { name: 'test', app: { id: 1 }, conclusion: 'success' },
          ...(bound
            ? [{ name: 'build', app: { id: 7 }, conclusion: null }]
            : []),
        ],
      };
    };
    /** @type {Observation[]} */
    const observations = [];
    const ready = await requiredContexts(get, 'main', sha, {
      named: true,
      observe: result => observations.push(result),
    });
    assert.equal(ready, true);
    assert.deepEqual(observations[0].missing, []);
    assert.deepEqual(
      observations[0].reported.filter(check => check.context === 'build'),
      [
        { context: 'build', app_id: null },
        ...(bound ? [{ context: 'build', app_id: 7 }] : []),
      ]
    );
  });
}

it('reports the queued required run and ignores unrelated names and apps', async () => {
  const required = { context: 'build', app_id: 7 };
  /** @param {string} path - Repository endpoint
   * @returns {Promise<unknown>} Candidate reports */
  const get = async path => {
    if (path.startsWith('branches/')) {
      return { checks: [required] };
    }
    if (path.startsWith('rules/')) {
      return [];
    }
    return path.includes('/status?')
      ? { statuses: [] }
      : {
          check_runs: [
            {
              id: 1,
              name: 'build',
              app: { id: 8 },
              conclusion: null,
              status: 'queued',
            },
            {
              id: 2,
              name: 'optional',
              app: { id: 7 },
              conclusion: null,
              status: 'queued',
            },
            {
              id: 3,
              name: 'build',
              app: { id: 7 },
              conclusion: null,
              status: 'queued',
            },
          ],
        };
  };
  /** @type {Observation[]} */
  const observations = [];
  const passed = await requiredContexts(get, 'main', sha, {
    observe: result => observations.push(result),
  });
  assert.equal(passed, false);
  assert.deepEqual(observations[0].pending, {
    id: 3,
    name: 'build',
    state: 'queued',
  });
});
