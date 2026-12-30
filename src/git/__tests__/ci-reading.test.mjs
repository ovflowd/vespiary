/** @import { Services } from '#services/types.d.ts' */
/** @import { HostDeps } from '../types.d.ts' */
/** @import { Snapshot } from '../ci/types.d.ts' */
/** @import { Project } from '#services/models.d.ts' */

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { it, mock } from 'node:test';

/** @import {FetchLike} from '../types.d.ts' */
/** @import {TestServices} from '#test/types.d.ts' */

const a = 'a'.repeat(40);
const b = 'b'.repeat(40);
const secret = 'private-test-credential';

/** What GitHub answers a request that does not say who it is. */
const NO_AGENT =
  '\r\nRequest forbidden by administrative rules. Please make sure your request has a User-Agent header (https://docs.github.com/en/rest/using-the-rest-api/troubleshooting-the-rest-api#user-agent-required). Check https://developer.github.com for other possible causes.\r\n';

/** @type {(url:string)=>Response} */
let github = () => new Response(null, { status: 500 });

mock.module('node:dns/promises', {
  namedExports: { lookup: async () => [{ address: '8.8.8.8', family: 4 }] },
});
mock.module('node:https', {
  namedExports: {
    /** GitHub behind the socket the daemon opens.
     * @param {URL} url - Endpoint
     * @param {{headers:Record<string,string>}} options - Request options
     * @param {(response:object)=>void} done - Response handler
     * @returns {EventEmitter<[never]> & { end: () => Promise<void>; }}
     */
    request: (url, { headers }, done) =>
      Object.assign(new EventEmitter(), {
        end: async () => {
          const response = headers['user-agent']
            ? github(url.href)
            : new Response(NO_AGENT, { status: 403 });
          const body = await response.arrayBuffer();
          done({
            statusCode: response.status,
            headers: Object.fromEntries(response.headers),
            async *[Symbol.asyncIterator]() {
              yield Buffer.from(body);
            },
          });
        },
      }),
  },
});

const { createTestServices } = await import('#test/services.mjs');
const { poll } = await import('../ci/observer.mjs');
const { hostDeps } = await import('../host-deps.mjs');
const { passing } = await import('#services/ci.mjs');

/**
 * @param {string} url - Request
 * @returns {string}
 */
const kindOf = url => {
  const [kind] =
    /** @type {[string,RegExp][]} */ ([
      ['branch', /\/branches\/main$/],
      ['history', /runs\?branch=main/],
      ['runs', /runs\?head_sha=/],
      ['checks', /check-runs/],
      ['jobs', /\/jobs\?/],
    ]).find(([, pattern]) => pattern.test(url)) ?? [];
  assert.ok(kind, url);
  return kind;
};
/**
 * GitHub as one commit's workflow run, its check and the branch history.
 * @returns {{ state: { sha: string; status: string; conclusion: string; broken: Record<string, (() => Response) | undefined>; asked: string[]; }; answer: (url: string) => Response; }}
 */
function repository() {
  const state = {
    sha: a,
    status: 'completed',
    conclusion: 'success',
    /** @type {Record<string,(()=>Response)|undefined>} */
    broken: {},
    /** @type {string[]} */
    asked: [],
  };
  /**
   * @param {number} id @param {string} name @param {string} conclusion
   * @returns {{ id: number; name: string; conclusion: string; status: string; head_sha: string; run_started_at: string; }}
   */
  const row = (id, name, conclusion) => ({
    id,
    name,
    conclusion,
    status: state.status,
    head_sha: state.sha,
    run_started_at: '2026-01-01T10:00:00Z',
  });
  /** @type {Record<string,()=>unknown>} */
  const answers = {
    branch: () => ({ commit: { sha: state.sha } }),
    // GitHub counts every run of the branch, however few it lists.
    history: () => ({
      total_count: 1782,
      workflow_runs: [row(1, 'Build', state.conclusion)],
    }),
    runs: () => ({
      total_count: 1,
      workflow_runs: [row(1, 'Build', state.conclusion)],
    }),
    checks: () => ({
      total_count: 1,
      check_runs: [row(9, 'Lint', state.conclusion)],
    }),
    jobs: () => ({
      total_count: 1,
      jobs: [{ id: 7, name: 'Linux', conclusion: state.conclusion }],
    }),
  };
  /**
   * @param {string} url - Request
   * @returns {Response}
   */
  const answer = url => {
    const kind = kindOf(url);
    state.asked.push(kind);
    return state.broken[kind]?.() ?? Response.json(answers[kind]());
  };
  return { state, answer };
}

/** @param {TestServices} t - Store
 * @param {FetchLike} [fetch] - GitHub, or the daemon's own fetch
 * @returns {Promise<{ ctx: { services: Services; log: { warn: (fields: any, text?: string) => void; }; host: HostDeps; }; logged: { fields: any; text: string; }[]; main: () => Promise<Snapshot>; project: Project; }>}
 */
async function setup(t, fetch) {
  const { services } = t;
  await services.git.createAccount({
    label: 'ci',
    host: 'github.com',
    hostType: 'github',
    method: 'token',
    secret,
    isDefault: true,
  });
  const project = await services.projects.create({
    name: 'demo',
    sourceKind: 'git',
    source: 'https://github.com/acme/demo.git',
    defaultBranch: 'main',
  });
  /** @type {{fields:any,text:string}[]} */
  const logged = [];
  const log = {
    /** @param {any} fields @param {string} [text] */
    warn: (fields, text = '') => {
      logged.push({ fields, text });
    },
  };
  const ctx = { services, log, host: hostDeps(t, { fetch }) };
  /**
   * The project's stored observation.
   * @returns {Promise<Snapshot>}
   */
  const main = async () => {
    const mains = await services.ci.mains(project.id);
    const snapshot = mains.get(project.id);
    assert.ok(snapshot);
    return snapshot;
  };
  return { ctx, logged, main, project };
}

it('reads CI through the fetch the daemon really uses', async () => {
  const { answer } = repository();
  github = answer;
  await using t = await createTestServices();
  const { ctx, main } = await setup(t);
  await poll(ctx, true);
  const seen = await main();
  assert.equal(seen.problem, undefined);
  assert.equal(seen.current?.state, 'passing');
});

const down = () => new Response(null, { status: 503 });
const denied = () =>
  Response.json(
    { message: 'Resource not accessible by personal access token' },
    { status: 403 }
  );

it('keeps what it read when one part of the answer is missing', async () => {
  await using t = await createTestServices();
  const { state, answer } = repository();
  const { ctx, logged, main, project } = await setup(t, async url =>
    answer(url)
  );
  state.broken = { checks: down };
  await poll(ctx, true);
  const partial = await main();
  assert.equal(partial.problem, undefined);
  assert.equal(partial.current?.state, 'unknown', 'a pass is never assumed');
  assert.equal(partial.green, undefined);
  assert.deepEqual(partial.current?.gap, {
    denied: false,
    text: 'Could not read all of CI from GitHub. Check runs: HTTP 503. Retrying automatically.',
  });
  assert.equal(partial.current?.runs[0].name, 'Build');
  assert.equal(logged.length, 1);
  assert.equal(logged[0].fields.projectId, project.id);
  assert.match(logged[0].fields.reason, /Check runs: HTTP 503/);

  state.sha = b;
  state.conclusion = 'failure';
  state.broken = { checks: down, jobs: down };
  t.clock.advance(300000);
  await poll(ctx);
  const red = await main();
  assert.equal(red.current?.state, 'failing');
  assert.deepEqual(red.current?.failures, ['Build']);
  assert.match(red.current?.gap?.text ?? '', /Jobs of Build: HTTP 503/);
  const incidents = await t.services.ci.red(null);
  assert.deepEqual(
    incidents.map(item => item.sha),
    [b]
  );

  state.conclusion = 'success';
  state.broken = {};
  t.clock.advance(299999);
  await poll(ctx);
  const waiting = await main();
  assert.equal(waiting.current?.state, 'failing');
  t.clock.advance(1);
  await poll(ctx);
  const whole = await main();
  assert.equal(whole.current?.state, 'passing');
  assert.equal(whole.current?.gap, undefined);
  assert.equal(whole.green, b);
  assert.equal(whole.retries, undefined);
});

it('asks for a missing part again, and says so only as long as that helps', async () => {
  await using t = await createTestServices();
  const { state, answer } = repository();
  const { ctx, main } = await setup(t, async url => answer(url));
  state.broken = { checks: down };
  await poll(ctx, true);
  for (const pause of [300000, 600000]) {
    t.clock.advance(pause);
    await poll(ctx);
  }
  const { retries, current } = await main();
  assert.equal(retries, 3);
  assert.match(
    current?.gap?.text ?? '',
    /HTTP 503\. Check the project’s GitHub account/
  );
});

it('says which access is missing for good and works without the check runs', async () => {
  await using t = await createTestServices();
  const { state, answer } = repository();
  const { ctx, main, project } = await setup(t, async url => answer(url));
  state.broken = { checks: denied };
  await poll(ctx, true);
  const partial = await main();
  assert.equal(partial.current?.state, 'unknown');
  assert.match(
    partial.current?.gap?.text ?? '',
    /Check runs: HTTP 403: Resource not accessible by personal access token\. Grant .*choose the workflows to watch/
  );
  state.asked = [];
  t.clock.advance(300000);
  await poll(ctx);
  assert.deepEqual(
    state.asked,
    ['branch', 'history'],
    'asking again changes nothing'
  );

  await t.services.projects.update(project.id, {
    providerOverrides: { ci: { workflows: ['Build'] } },
  });
  state.asked = [];
  await poll(ctx, true);
  const chosen = await main();
  assert.equal(chosen.current?.state, 'passing');
  assert.ok(!state.asked.includes('checks'));
});

it('stops calling a failure temporary when it stays, and asks again after an update', async () => {
  await using t = await createTestServices();
  const { state, answer } = repository();
  const { ctx, logged, main } = await setup(t, async url => answer(url));
  state.broken = {
    branch: () =>
      new Response(`${NO_AGENT} ${secret}`, {
        status: 403,
        headers: { 'content-type': 'text/html' },
      }),
  };
  await poll(ctx, true);
  const first = await main();
  assert.match(
    first.problem ?? '',
    /^Could not read CI from GitHub\. Branch main: HTTP 403: Request forbidden by administrative rules\..* Retrying automatically\.$/
  );
  for (const pause of [300000, 600000]) {
    t.clock.advance(pause);
    await poll(ctx);
  }
  const third = await main();
  assert.equal(third.retries, 3);
  assert.doesNotMatch(third.problem ?? '', /Retrying/);
  assert.match(third.problem ?? '', /Check the project’s GitHub account/);
  assert.equal(logged.length, 3);
  assert.match(logged[2].fields.reason, /User-Agent header/);
  assert.doesNotMatch(JSON.stringify([third, logged]), new RegExp(secret));

  state.broken = {};
  await poll(ctx, true);
  const waiting = await main();
  assert.ok(waiting.problem, 'the same daemon waits for its next try');
  await poll(ctx, true, true);
  const fresh = await main();
  assert.equal(fresh.problem, undefined);
  assert.equal(fresh.current?.state, 'passing');
});

it('asks again after a restart for a part that was denied', async () => {
  await using t = await createTestServices();
  const { state, answer } = repository();
  const { ctx, main } = await setup(t, async url => answer(url));
  state.broken = { checks: denied };
  await poll(ctx, true);
  const partial = await main();
  assert.equal(partial.current?.state, 'unknown');
  state.broken = {};
  await poll(ctx, true, true);
  const whole = await main();
  assert.equal(whole.current?.state, 'passing');
});

it('asks less often once a run waited for two hours and a part is missing', async () => {
  await using t = await createTestServices();
  const { state, answer } = repository();
  const { ctx, logged, main } = await setup(t, async url => answer(url));
  state.status = 'waiting';
  state.broken = { checks: down };
  await poll(ctx, true);
  t.clock.advance(7200000);
  await poll(ctx);
  const late = await main();
  assert.equal(late.current?.state, 'queued');
  state.asked = [];
  logged.length = 0;
  for (let seconds = 0; seconds < 595; seconds += 5) {
    t.clock.advance(5000);
    await poll(ctx);
  }
  assert.deepEqual(state.asked, []);
  assert.deepEqual(logged, []);
  t.clock.advance(5000);
  await poll(ctx);
  assert.deepEqual(state.asked, ['branch', 'history', 'runs', 'checks']);
});

it('proves that a branch passes only with runs of all workflows', async () => {
  await using t = await createTestServices();
  const { state, answer } = repository();
  const { ctx, main, project } = await setup(t, async url => answer(url));
  const { id } = project;
  const proven = async () => {
    await t.services.ci.schedule(id);
    await poll(ctx);
    const seen = await main();
    assert.equal(seen.current?.state, 'passing');
    const greens = await passing(t, [id]);
    return greens.has(id);
  };
  state.conclusion = 'skipped';
  const skipped = await proven();
  assert.equal(skipped, false, 'nothing ran');
  state.conclusion = 'success';
  const all = await proven();
  assert.equal(all, true);
  await t.services.projects.update(id, {
    providerOverrides: { ci: { workflows: ['Build'] } },
  });
  const some = await proven();
  assert.equal(some, false, 'nobody asked for the other workflows');
});

it('observes the other projects when one cannot be saved', async () => {
  await using t = await createTestServices();
  const { answer } = repository();
  const { ctx, logged, main, project } = await setup(t, async url =>
    answer(url)
  );
  const broken = await t.services.projects.create({
    name: 'broken',
    sourceKind: 'git',
    source: 'https://github.com/acme/broken.git',
    defaultBranch: 'main',
  });
  const { ci } = t.services;
  const services = {
    ...t.services,
    ci: {
      ...ci,
      due: async () => {
        const watches = await ci.due();
        return watches.toSorted(watch =>
          watch.project === broken.id ? -1 : 1
        );
      },
      /** @type {typeof ci.save} */
      save: async (watch, ...rest) => {
        if (watch.project === broken.id) {
          throw new Error('disk full');
        }
        await ci.save(watch, ...rest);
      },
    },
  };
  await poll({ ...ctx, services }, true);
  const seen = await main();
  assert.equal(seen.current?.state, 'passing');
  assert.deepEqual(
    logged.map(({ fields }) => fields.projectId),
    [broken.id, broken.id]
  );
  assert.equal(logged[1].fields.reason, 'disk full');
  assert.notEqual(project.id, broken.id);
});
