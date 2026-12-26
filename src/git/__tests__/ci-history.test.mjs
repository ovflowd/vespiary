/** @import { Services } from '#services/types.d.ts' */
/** @import { HostDeps } from '../types.d.ts' */
/** @import { Project } from '#services/models.d.ts' */

import assert from 'node:assert/strict';
import { it } from 'node:test';

import { createTestServices } from '#test/services.mjs';

import { github } from '../ci/github.mjs';
import { poll } from '../ci/observer.mjs';
import { hostDeps } from '../host-deps.mjs';

/** @import {FetchLike} from '../types.d.ts' */
/** @import {TestServices} from '#test/types.d.ts' */

const sha = 'e'.repeat(40);
const secret = 'private-test-credential';
const result = {
  head_sha: sha,
  id: 101,
  status: 'completed',
  name: 'Build',
  conclusion: 'success',
  started_at: '2026-01-01T10:00:00Z',
};

/** @param {TestServices} t - Store
 * @param {FetchLike} fetch - GitHub API
 * @returns {Promise<{ ctx: { services: Services; host: HostDeps; }; p: Project; }>}
 */
async function setup(t, fetch) {
  const { services } = t;
  const p = await services.projects.create({
    sourceKind: 'git',
    source: 'git@github.com:org/demo.git',
    name: 'demo',
  });
  await services.git.createAccount({
    label: 'app',
    host: 'github.com',
    hostType: 'github',
    method: 'token',
    secret,
    isDefault: true,
  });
  return { ctx: { services, host: hostDeps(t, { fetch }) }, p };
}

it('reads later check pages and limits backfilled default branch history to ten runs', async () => {
  await using t = await createTestServices();
  const { ctx, p } = await setup(t, async url => {
    if (url.endsWith('/demo')) {
      return Response.json({ default_branch: 'stable' });
    }
    if (url.endsWith('/branches/stable')) {
      return Response.json({ commit: { sha } });
    }
    if (url.includes('branch=stable')) {
      const runs = Array.from({ length: 15 }, (_, i) => ({
        ...result,
        id: i + 1,
        started_at: '2025-01-01T10:00:00Z',
      }));
      return Response.json({ workflow_runs: runs });
    }
    if (url.includes('head_sha=')) {
      return Response.json({ workflow_runs: [result] });
    }
    const check = url.endsWith('&page=2')
      ? { ...result, id: 201, name: `Lint ${secret}`, conclusion: 'failure' }
      : { ...result, id: 200 };
    return Response.json({ total_count: 2, check_runs: [check] });
  });
  const { services: s } = t;
  await poll(ctx, true);
  const mains = await s.ci.mains(p.id);
  const main = mains.get(p.id);
  assert.equal(main?.branch, 'stable');
  assert.equal(main?.current?.state, 'failing');
  assert.equal(main?.current?.url, 'https://github.com/org/demo/runs/201');
  assert.equal(main?.history?.length, 10);
  assert.equal(main?.history?.[0].id, 101);
  assert.doesNotMatch(JSON.stringify(main), /private-test-credential/);
  await s.projects.update(p.id, {
    providerOverrides: { ci: { notify: false } },
  });
  const muted = await s.ci.red(null, true);
  const status = await s.ci.red([p.id]);
  assert.equal(muted.length, 0);
  assert.equal(status.length, 1);
  await s.projects.update(p.id, {
    providerOverrides: { ci: { observe: false } },
  });
  const hidden = await s.ci.red(null);
  assert.deepEqual(hidden, []);
});

it('discards late results after refresh and never alerts for a failed branch alone', async () => {
  await using t = await createTestServices();
  const { ctx, p } = await setup(t, async url =>
    url.includes('check-runs')
      ? Response.json({ check_runs: [{ ...result, conclusion: 'failure' }] })
      : Response.json({ workflow_runs: [] })
  );
  const { ci } = t.services;
  await ci.schedule(p.id, sha);
  const [watch] = await ci.due();
  await ci.schedule(p.id, sha);
  await ci.save(watch, {}, null);
  await poll(ctx);
  const results = await ci.results([sha]);
  assert.equal(results.get(p.id + sha)?.state, 'failing');
  const red = await ci.red(null);
  assert.deepEqual(red, []);
  const pending = await ci.due();
  assert.deepEqual(pending, []);
});

it('rejects off-host log redirects and oversized downloads', async () => {
  await using t = await createTestServices();
  let calls = 0;
  const { ctx, p } = await setup(t, async () => {
    calls++;
    if (calls === 1) {
      return Response.redirect('https://unrelated.invalid/?key=hidden', 302);
    }
    return new Response('x'.repeat(256 * 1024 + 1));
  });
  const host = await github(ctx, p);
  const job = { id: 75, name: 'Check', steps: [] };
  await assert.rejects(host.log(job), /Unexpected artifact host/);
  await assert.rejects(host.log(job), /too large/);
  assert.equal(calls, 2);
});
