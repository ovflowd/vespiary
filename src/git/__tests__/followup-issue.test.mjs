import assert from 'node:assert/strict';
import { describe, it, mock } from 'node:test';

import * as network from '#src/githosts/network.mjs';

import { digest } from '../queue/policy.mjs';

// The daemon reaches hosts through the address-checked client, not the global
// fetch: hand its requests to the fake each case installs.
mock.module('#src/githosts/network.mjs', {
  namedExports: {
    ...network,
    /**
     * Stands in for the guarded client.
     * @returns {(url: string, init: RequestInit) => Promise<Response>}
     */
    guardedFetch:
      () =>
      /**
       * @param {string} url - Endpoint
       * @param {RequestInit} init - Request
       * @returns {Promise<Response>}
       */
      (url, init) =>
        globalThis.fetch(url, init),
  },
});

const { startTestDaemon, expectJson } = await import('#test/daemon.mjs');
const { createTestServices } = await import('#test/services.mjs');
const { exportIssue } = await import('../followup-issue.mjs');

/** @import {ModuleContext} from '#src/types.d.ts' */

describe('recovers follow-up exports without duplicating issues', () => {
  for (const hostType of /** @type {const} */ (['github', 'gitlab'])) {
    for (const failure of [
      'DNS',
      '410',
      'lost response',
      'confirmed missing',
      '408',
      '503',
    ]) {
      it(`recovers ${hostType} issue export after ${failure}`, async t => {
        await using db = await createTestServices();
        const host = failure === 'DNS' ? 'git.example.org' : `${hostType}.com`;
        const prefix = failure === 'DNS' ? '/git' : '';
        const apiUrl = prefix
          ? `https://${host}${prefix}/api/${hostType === 'github' ? 'v3' : 'v4'}`
          : undefined;
        const source = `https://${host}${prefix}/org/demo.git`;
        const project = await db.services.projects.create({
          name: 'demo',
          sourceKind: 'git',
          source,
        });
        await db.services.git.createAccount({
          label: 'host',
          host,
          hostType,
          apiUrl,
          method: 'token',
          secret: 'fake',
          isDefault: true,
        });
        const id = 'a'.repeat(64);
        await db.store.run(
          `INSERT INTO review_followups (id, project_id, work_id, review_id, head, source_digest, fingerprint, finding, reason, created_at, seen_at, works, private_context)
    VALUES (?,?,?,?,?,?,?,?,?,?,1,'work',?)`,
          [
            id,
            project.id,
            'work',
            'review',
            'a'.repeat(40),
            digest(source),
            id,
            JSON.stringify({
              class: 'docs',
              location: { file: 'README.md', symbol: 'intro', line: 1 },
              suggestion: 'Clarify',
            }),
            'below-release-bar',
            1,
            0,
          ]
        );
        let posts = 0;
        let reads = 0;
        let description = '';
        t.mock.method(
          globalThis,
          'fetch',
          async (
            /** @type {string} */ url,
            /** @type {RequestInit} */ init
          ) => {
            if (apiUrl) {
              const target =
                hostType === 'github'
                  ? 'repos/org/demo'
                  : 'projects/org%2Fdemo';
              assert.equal(url.split('?')[0], `${apiUrl}/${target}/issues`);
            }
            if (init.method === 'POST') {
              posts++;
              const data = JSON.parse(String(init.body));
              description = data.body ?? data.description;
              if (posts > 1) {
                return Response.json({ number: 7, iid: 7 });
              }
              if (failure === 'DNS') {
                const error = Object.assign(new Error('lookup'), {
                  code: 'EAI_AGAIN',
                });
                throw hostType === 'github'
                  ? error
                  : new TypeError('fetch failed', { cause: error });
              }
              if (Number(failure)) {
                return new Response(null, { status: Number(failure) });
              }
              throw new Error('lost response');
            }
            reads++;
            assert.match(url, /state=all/);
            return Response.json(
              reads === 1 || failure === 'confirmed missing'
                ? []
                : [
                    hostType === 'github'
                      ? { body: description, number: 7 }
                      : { description, iid: 7 },
                  ]
            );
          }
        );
        const publish = (confirmedMissing = false) =>
          exportIssue(
            /** @type {ModuleContext} */ (/** @type {unknown} */ (db)),
            { projects: [project.id] },
            id,
            confirmedMissing ? { actor: 'owner', confirmedMissing } : 'owner'
          );
        await assert.rejects(publish());
        assert.ok(description.includes(`<!-- vespiary-followup:${id} -->`));
        const rejected = ['DNS', '410'].includes(failure);
        if (!rejected) {
          await assert.rejects(publish(), /pending confirmation/);
        }
        const recovered = await publish(
          ['confirmed missing', '503'].includes(failure)
        );
        assert.equal(
          recovered.issueUrl,
          `https://${host}${prefix}/org/demo/${hostType === 'github' ? '' : '-/'}issues/7`
        );
        const repeated = await publish();
        assert.equal(repeated.issueUrl, recovered.issueUrl);
        assert.deepEqual(
          { posts, reads },
          {
            posts: rejected || failure === 'confirmed missing' ? 2 : 1,
            reads: rejected ? 0 : 2,
          }
        );
      });
    }
  }
});

for (const hostType of /** @type {const} */ (['github', 'gitlab'])) {
  it(`publishes only the confirmed ${hostType} draft and recovers a lost reply once`, async t => {
    await using db = await startTestDaemon();
    const host = `${hostType}.com`;
    const project = await db.services.projects.create({
      name: 'demo',
      sourceKind: 'git',
      source: `https://${host}/org/demo.git`,
      defaultBranch: 'main',
      pushBranches: true,
      providerOverrides: {
        issues: { writes: true },
        mergeQueue: { enabled: true },
      },
    });
    await db.services.git.createAccount({
      label: 'host',
      host,
      hostType,
      method: 'token',
      secret: 'fake-credential',
      isDefault: true,
    });
    const writer = { by: 'cli', personId: null, steer: true };
    const goal = await db.services.tasks.addGoal(
      { project: project.id, title: 'Search' },
      writer
    );
    const { id } = await db.services.tasks.add(
      {
        project: project.id,
        goal: goal.id,
        title: 'A sitemap',
        body: 'Include pages\nfake-credential',
      },
      writer
    );
    let visible = false;
    let isPublic = true;
    const posts = /** @type {any[]} */ ([]);
    t.mock.method(
      globalThis,
      'fetch',
      async (/** @type {string} */ url, /** @type {RequestInit} */ init) => {
        if (init.method === 'POST') {
          posts.push(JSON.parse(String(init.body)));
          throw new Error('lost response');
        }
        const issue = { ...posts[0], number: 42, iid: 42, state: 'open' };
        if (url.includes('/issues?')) {
          return Response.json(visible ? [issue] : []);
        }
        if (url.endsWith('/issues/42')) {
          return Response.json(issue);
        }
        return Response.json(
          hostType === 'github'
            ? { private: !isPublic }
            : { visibility: isPublic ? 'public' : 'private' }
        );
      }
    );
    const path = `/api/v1/tasks/planned/${id}/issue`;
    const response = await db.adminFetch(path);
    const { preview } = await expectJson(response, 200);
    const { title, body, visibility } = preview;
    assert.equal(visibility, 'public');
    assert.equal(title, 'A sitemap');
    assert.match(body, /Include pages/);
    assert.doesNotMatch(body, /fake-credential/);
    const publish = () =>
      db.adminFetch(path, {
        method: 'POST',
        body: { confirm: true, digest: preview.digest },
      });
    const unconfirmed = await db.adminFetch(path, {
      method: 'POST',
      body: { digest: preview.digest },
    });
    assert.equal(unconfirmed.status, 400);
    isPublic = false;
    const stale = await publish();
    assert.equal(stale.status, 409);
    assert.equal(posts.length, 0);
    isPublic = true;
    const lost = await publish();
    assert.equal(lost.status, 503);
    const pending = await publish();
    assert.equal(pending.status, 409);
    visible = true;
    const recovered = await publish();
    const { task } = await expectJson(recovered, 200);
    assert.equal(task.issue.key, '42');
    assert.equal(task.issueLink.mark, hostType);
    assert.equal(
      task.issueLink.url,
      `https://${host}/org/demo/${hostType === 'github' ? '' : '-/'}issues/42`
    );
    assert.equal(task.fromIssue, false);
    assert.equal(task.goalId, goal.id);
    const started = await db.adminFetch(`/api/v1/tasks/planned/${id}/start`, {
      method: 'POST',
      body: { revision: task.revision },
    });
    const { task: running } = await expectJson(started, 200);
    const job = await db.services.jobs.get(running.jobId);
    assert.equal(job.metadata.issueTask, 'held');
    assert.doesNotMatch(job.prompt, /vespiary-task:/);
    const repeated = await publish();
    assert.equal(repeated.status, 409);
    assert.deepEqual(posts, [
      hostType === 'github' ? { title, body } : { title, description: body },
    ]);
  });
}
