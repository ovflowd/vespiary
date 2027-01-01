import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { expectJson, signIn, startTestDaemon } from '#test/daemon.mjs';
import { routeModules } from '#test/route-modules.mjs';

import { CACHED_GETS, FOLLOW_POLL_MS, IN_LINE_GETS } from '../constants.mjs';

/** @import { TestDaemon } from '#test/types.d.ts' */

/** @type {TestDaemon} */
let d;
/** @type {Record<string, string>} */
let owner;
/** @type {string} */
let project;

before(async () => {
  d = await startTestDaemon({ modules: routeModules() });
  const olga = await d.services.people.create({
    name: 'Olga',
    roles: ['owner'],
  });
  ({ headers: owner } = await signIn(d, olga.id));
  ({ id: project } = await d.services.projects.create({
    name: 'site',
    sourceKind: 'path',
    source: '/srv/site',
  }));
});

after(() => d.stop());

/**
 * Reads a page as a browser does.
 *
 * @param {string} path - Under /api/v1
 * @returns {Promise<any>} The answer
 */
const read = async path => {
  const response = await d.httpFetch(`/api/v1${path}`, { headers: owner });
  const body = await expectJson(response, 200);

  return body;
};

/** @returns {number} Reads answered from memory so far */
const hits = () => d.services.health.cache()?.hits ?? 0;

/**
 * Whether reading a path again takes anything from memory.
 *
 * @param {string} path - The page
 * @param {() => Promise<unknown>} [again] - How to read it
 * @returns {Promise<boolean>} True when it did
 */
const fromMemory = async (path, again = () => read(path)) => {
  await again();
  const earlier = hits();
  await again();

  return hits() > earlier;
};

// The mode that compares hits with the database also counts reads no page made.
const skip = Boolean(process.env.VESPIARY_TEST_CACHE_VERIFY);

describe('the read cache behind the API', { skip }, () => {
  it('names only routes there are, none that decides', () => {
    const wrong = [...CACHED_GETS].filter(
      url =>
        IN_LINE_GETS.has(url) ||
        !d.daemon.server.app.hasRoute({ method: 'GET', url })
    );

    assert.deepEqual(wrong, []);
  });

  it("answers a dashboard page's reads from memory", async () => {
    for (const path of ['/projects', '/jobs']) {
      const found = await fromMemory(path);

      assert.equal(found, true, path);
    }
  });

  it('shows a change on the next read', async () => {
    await read('/projects');
    await d.services.projects.update(project, { defaultBranch: 'next' });
    const { projects } = await read('/projects');

    assert.equal(
      projects.find((/** @type {any} */ item) => item.id === project)
        .defaultBranch,
      'next'
    );
  });

  it('serves no program, and no page that decides or is not listed', async () => {
    const program = await fromMemory('/projects', () =>
      d.adminFetch('/api/v1/projects')
    );

    assert.equal(program, false, 'the command line');

    for (const path of ['/people', '/settings']) {
      const found = await fromMemory(path);

      assert.equal(found, false, path);
    }
  });

  it('takes nothing from memory for a followed file', async () => {
    const { id } = await d.services.queue.enqueue(
      { project: 'site', title: 'followed', prompt: 'p' },
      { by: 'test' }
    );
    const response = await d.httpFetch(`/api/v1/jobs/${id}/output?follow=1`, {
      headers: owner,
    });
    const earlier = hits();
    // The stream looks at its job each time.
    await delay(3 * FOLLOW_POLL_MS);
    const later = hits();
    await d.services.queue.cancel(id, { by: 'test' });
    const sent = await response.text();

    assert.match(sent, /event: end/);
    assert.equal(later, earlier);
  });

  it('keeps nothing where the config switches it off', async () => {
    await using off = await startTestDaemon({
      env: { VESPIARY_STORE_CACHE: 'false' },
    });

    assert.equal(off.services.health.cache(), null);
  });

  it('tells in the metrics what it did', async () => {
    const response = await d.adminFetch('/metrics');
    const text = await response.text();

    assert.match(
      text,
      /^vespiary_store_cache_reads_total\{[^}]*result="hit"\} [1-9]/m
    );
  });
});
