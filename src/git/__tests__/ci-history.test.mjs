/** @import { Services } from '#services/types.d.ts' */
/** @import { HostDeps } from '../types.d.ts' */
/** @import { Project } from '#services/models.d.ts' */

import assert from 'node:assert/strict';
import { it } from 'node:test';

import { createTestServices } from '#test/services.mjs';

import { excerpt } from '../ci/client.mjs';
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

it('rejects off-host log redirects', async () => {
  await using t = await createTestServices();
  let calls = 0;
  const { ctx, p } = await setup(t, async () => {
    calls++;
    return Response.redirect('https://unrelated.invalid/?key=hidden', 302);
  });
  const host = await github(ctx, p);
  const job = { id: 75, name: 'Check', steps: [] };
  await assert.rejects(host.log(job), /Unexpected artifact host/);
  assert.equal(calls, 1);
});

const START = Date.parse('2026-01-01T10:00:00Z');
/** @param {number} second - Since the job began
 * @param {string} text
 * @returns {string} A line as GitHub writes it */
const line = (second, text) =>
  `${new Date(START + second * 1000).toISOString()} ${text}\n`;
/** @param {number} from - Second of the first line @param {number} count @param {string} text
 * @returns {string} One line a second */
const lines = (from, count, text) =>
  Array.from({ length: count }, (_, i) => line(from + i, text)).join('');

/** @param {string[]} parts - What GitHub sends one after the other
 * @param {{start:number,end:number}} [step] - Seconds of the failed step
 * @returns {Promise<{text:string,sent:number}>} The excerpt, and how many parts were read */
async function readLog(parts, step) {
  await using t = await createTestServices();
  let sent = 0;
  const { ctx, p } = await setup(t, async () => {
    const body = new ReadableStream(
      {
        pull(controller) {
          const part = parts[sent++];
          if (part === undefined) {
            controller.close();
          } else {
            controller.enqueue(new TextEncoder().encode(part));
          }
        },
      },
      { highWaterMark: 0 }
    );
    return new Response(body);
  });
  const host = await github(ctx, p);
  const steps = step
    ? [
        {
          name: 'Test',
          start: START + step.start * 1000,
          end: START + step.end * 1000,
        },
      ]
    : [];
  const text = await host.log({ id: 75, name: 'Check', steps });
  return { text, sent };
}
const CHECKOUT = line(1, 'git config extraheader AUTHORIZATION: basic ***');

it('finds the failure in a log of a real size behind a checkout', async () => {
  const parts = [
    CHECKOUT,
    lines(10, 2000, 'passes '.repeat(20)),
    line(3000, '##[error]first broke'),
    'expected 1, got 2\n',
    lines(3001, 3000, 'passes '.repeat(20)),
    line(6100, 'last broke'),
    line(6200, 'cleanup'),
  ];
  assert.ok(parts.join('').length > 700_000);
  const { text } = await readLog(parts, { start: 10, end: 6100 });
  assert.match(text, /first broke\nexpected 1, got 2/);
  assert.match(text, /last broke/);
  assert.doesNotMatch(text, /cleanup|AUTHORIZATION/);
  assert.ok(text.length <= 4000);
});

it('holds a few MB of a log and stops after the failed step', async () => {
  const chatty = lines(10, 10_000, 'x'.repeat(100));
  const parts = [
    CHECKOUT,
    ...Array.from({ length: 8 }, () => chatty),
    line(20_000, 'it broke'),
    line(20_001, 'half a second later'),
    line(20_002, 'cleanup'),
    ...Array.from({ length: 8 }, () => lines(20_003, 100, 'cleanup')),
  ];
  const { text, sent } = await readLog(parts, { start: 10, end: 20_001 });
  assert.match(text, /it broke\n.*half a second later\n?$/);
  assert.ok(sent < parts.length, `${sent} parts`);
});

it('gives the end of a log whose failed step has no lines', async () => {
  const parts = [lines(10, 5000, 'x'.repeat(100)), line(6000, 'it broke')];
  const without = await readLog(parts);
  assert.match(without.text, /it broke/);
  const { text } = await readLog(parts, { start: 9000, end: 9001 });
  assert.match(text, /it broke/);
});

it('shows no half of a credential where it cuts a log', () => {
  const key = `ghp_${'A1b2'.repeat(9)}`;
  const block = `-----BEGIN PRIVATE KEY-----\n${'QUJD\n'.repeat(2000)}-----END PRIVATE KEY-----\n`;
  const failure = { id: 7, name: 'Build', steps: [] };
  for (let shift = 0; shift < 120; shift++) {
    const words = `${'-'.repeat(shift)} ${`${key} `.repeat(400)}`;
    const text = excerpt(
      `${block}${words}##[error]broke ${words}${block}end`,
      failure,
      secret
    );
    assert.doesNotMatch(text, /A1b2|QUJD/);
    assert.match(text, /end$/);
  }
});

for (const [what, length, later] of /** @type {const} */ ([
  ['is longer than a line', 3500, ''],
  [
    'is followed by much that is masked',
    1000,
    `https://h.test/p?${'q'.repeat(3000)}`,
  ],
])) {
  it(`shows no part of a value over several lines that ${what}`, () => {
    // Every twelve characters of it are told from the rest of the log.
    const value = Array.from(
      { length: length / 5 },
      (_, i) => `S${String(i).padStart(4, '0')}`
    ).join('');
    const rows = value.match(/.{1,75}/g) ?? [];
    const failure = { id: 7, name: 'Build', steps: [] };
    for (let after = 0; after < 130; after += 3) {
      const words = 'ok, a line of an ordinary build\n'.repeat(after);
      for (const mark of ['', '##[error]Process completed\n']) {
        const text = excerpt(
          `start\nMY_SECRET="${rows.join('\n')}"\n${words}${mark}${words}${later}\nend`,
          failure,
          secret
        );
        assert.doesNotMatch(text, /S\d{4}S\d{4}/, `${after} lines later`);
        assert.match(text, /end$/);
      }
    }
  });
}

it('shows the error although a word before it looks like a header', () => {
  const failure = { id: 7, name: 'Build', steps: [] };
  for (const word of ['basic rendering', 'Unexpected token: x', 'bearer of']) {
    const text = excerpt(
      `start\n✔ ${word} works\n##[error]Expected 1, got 2\nend`,
      failure,
      secret
    );
    assert.match(text, /##\[error\]Expected 1, got 2/, word);
  }
});

it('masks each of these errors whole, and private keys over all of them', () => {
  const failure = { id: 7, name: 'Build', steps: [] };
  const login = `https://user:${'Pa5s'.repeat(300)}@host.test/x`;
  const key = [
    '-----BEGIN PRIVATE KEY-----',
    'QUJD',
    'QUJD',
    '-----END PRIVATE KEY-----',
  ];
  for (let shift = 900; shift < 1000; shift += 7) {
    const text = excerpt(
      [
        '✔ basic rendering works',
        ...key.map(part => `##[error]${part}`),
        `##[error]${'x '.repeat(shift / 2)}${login}`,
        'end',
      ].join('\n'),
      failure,
      secret
    );
    assert.match(text, /##\[error\]/);
    assert.doesNotMatch(text, /Pa5s|QUJD/);
    assert.ok(text.length <= 4000, String(text.length));
  }
});
