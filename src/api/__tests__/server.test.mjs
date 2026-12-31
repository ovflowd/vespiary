import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { dirname } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { BODY_LIMIT } from '#api/constants.mjs';
import { createLogger } from '#core/logger.mjs';
import { VERSION } from '#core/version.mjs';
import { waitingForMemory } from '#executor/limits.mjs';
import { CommitUnknown, StoreAway } from '#store/errors.mjs';
import { expectJson, startTestDaemon } from '#test/daemon.mjs';
import { tempDirectory } from '#test/temp.mjs';
import { acknowledge } from '#test/terms.mjs';

/** @import { TestDaemon } from '#test/types.d.ts' */

/** @type {TestDaemon} */
let d;
before(async () => {
  d = await startTestDaemon();
});
after(() => d.stop());

/**
 * @param {number} usedPercent - Read @param {number} observedAt - When
 * @returns {{ kind: string; usedPercent: number; resetsAt: null; windowMinutes: number; observedAt: number; }} A usage window.
 */
const reading = (usedPercent, observedAt) => ({
  kind: 'session',
  usedPercent,
  resetsAt: null,
  windowMinutes: 300,
  observedAt,
});

describe('API server', () => {
  it('accepts a bodyless follow-up export and checks the requested record', async () => {
    const response = await d.adminFetch('/api/v1/followups/missing/export', {
      method: 'POST',
    });
    assert.equal(response.status, 404);
  });

  it('tells programs to repeat only what was not saved while the database is away', async t => {
    const away = new StoreAway(new Error('connect ECONNREFUSED 10.0.0.1'));
    for (const [error, retryAfter] of /** @type {const} */ ([
      [away, '2'],
      [new CommitUnknown(away), null],
    ])) {
      const failing = t.mock.method(d.services.followups, 'list', async () => {
        throw error;
      });
      const response = await d.adminFetch('/api/v1/followups');
      failing.mock.restore();
      const body = await response.json();

      assert.equal(response.status, 503);
      assert.equal(response.headers.get('retry-after'), retryAfter);
      assert.equal(body.error.message, error.message);
      assert.doesNotMatch(JSON.stringify(body), /ECONNREFUSED/);
    }
  });

  it('pages matching audit entries and bounds them by UTC day', async () => {
    const ids = [];
    for (const target of ['match_1', 'matchX1', 'MATCH_1']) {
      const id = await d.services.audit.record({
        actor: 'tester',
        via: 'socket',
        action: 'fixture.check',
        target,
      });
      ids.push(id);
    }
    for (const search of ['TESTER', 'fixture.ch']) {
      const response = await d.adminFetch(
        `/api/v1/audit?action=fixture.check&search=${search}`
      );
      const matches = await expectJson(response, 200);
      assert.equal(matches.entries.length, 3);
    }
    const url =
      '/api/v1/audit?limit=1&search=match_1&action=fixture.check&actor=tester';
    const first = await d.adminFetch(url);
    const one = await expectJson(first, 200);
    assert.equal(one.next, ids[2]);
    const day = new Date(one.entries[0].at).toISOString().slice(0, 10);
    const second = await d.adminFetch(
      `${url}&before=${one.next}&since=${day}&until=${day}`
    );
    const two = await expectJson(second, 200);
    assert.equal(two.entries[0].id, ids[0]);
    assert.equal(two.next, null);
    const past = await d.adminFetch(`${url}&until=1970-01-01`);
    const empty = await expectJson(past, 200);
    assert.deepEqual(empty.entries, []);
    const invalid = await d.adminFetch(`${url}&since=bad`);
    assert.equal(invalid.status, 400);
  });

  it('serves health and readiness without auth', async () => {
    const health = await d.httpFetch('/healthz');
    const healthBody = await expectJson(health, 200);
    assert.deepEqual(healthBody, { ok: true });
    const ready = await d.httpFetch('/readyz');
    const readyBody = await expectJson(ready, 200);
    assert.deepEqual(readyBody, { ok: true, leader: true });

    const { ping } = d.services.health;
    d.services.health.ping = async () => {
      throw new Error(
        'password authentication failed for user "vespiary" at db.internal:5432'
      );
    };
    try {
      const down = await d.httpFetch('/readyz');
      const downBody = await expectJson(down, 503);
      assert.deepEqual(downBody, { ok: false, error: 'E_UNAVAILABLE' });
    } finally {
      d.services.health.ping = ping;
    }
  });

  it('answers an unknown route before its body, counted by the rate limit', async () => {
    const sent = httpRequest(`${d.url}/nothing`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': String(BODY_LIMIT),
      },
    });

    try {
      sent.flushHeaders();
      const [response] = await once(sent, 'response', {
        signal: AbortSignal.timeout(5000),
      });
      assert.equal(response.statusCode, 404);
      assert.ok(response.headers['x-ratelimit-remaining']);
    } finally {
      sent.destroy();
    }
  });

  it('sets a strict CSP and security headers', async () => {
    const response = await d.httpFetch('/healthz');
    const csp = String(response.headers.get('content-security-policy'));
    assert.match(csp, /default-src 'self'/);
    assert.match(csp, /script-src 'self'(;|$)/);
    assert.doesNotMatch(csp, /unsafe-inline/);
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    await response.body?.cancel();
  });

  it('logs route templates without path values or queries', async () => {
    /** @type {string[]} */
    const lines = [];
    const log = createLogger({
      level: 'debug',
      destination: {
        write(line) {
          lines.push(line);
        },
      },
    });
    await using daemon = await startTestDaemon({ log });
    const response = await daemon.adminFetch(
      '/api/v1/projects/private-project?q=private-search'
    );
    await expectJson(response, 404);
    const requests = lines
      .map(line => JSON.parse(line))
      .filter(entry => entry.msg === 'request');
    assert.ok(requests.some(entry => entry.url === '/api/v1/projects/:id'));
    assert.doesNotMatch(
      JSON.stringify(requests),
      /private-project|private-search/
    );
  });

  it('gives the unix socket the admin role', async () => {
    const response = await d.adminFetch('/api/v1/status');
    const status = await expectJson(response, 200);
    assert.equal(status.node.leader, true);
    assert.equal(status.node.mode, 'standalone');
    assert.equal(status.jobs.queued, 0);
    assert.equal(status.orchestrator.state, 'unknown');
  });

  it("reports main's state, and every orchestrator's next to it", async () => {
    await d.services.settings.update('orchestrator', {
      instances: [{ id: 'second', provider: 'codex', enabled: false }],
    });
    try {
      await d.services.eventsLog.append('orchestrator.state', {
        data: { orchestratorId: 'main', state: 'running' },
      });
      await d.services.eventsLog.append('orchestrator.state', {
        data: { orchestratorId: 'second', state: 'failed', error: 'exit 1' },
      });
      const response = await d.adminFetch('/api/v1/status');
      const status = await expectJson(response, 200);
      assert.equal(status.orchestrator.state, 'running');
      assert.equal(status.orchestrator.orchestratorId, 'main');
      assert.deepEqual(
        status.orchestrators.map((/** @type {any} */ entry) => [
          entry.id,
          entry.state,
          entry.error,
        ]),
        [
          ['main', 'running', null],
          ['second', 'failed', 'exit 1'],
        ]
      );
    } finally {
      await d.services.settings.update('orchestrator', { instances: [] });
    }
  });

  it('names an orchestrator whose question was not filed, also while its proposal of checks waits', async () => {
    const { approvals, kv } = d.services;
    await kv.set('orchestrator', 'unfiledDecision', true);
    const option = { label: 'No', consequence: 'Nothing changes.' };
    const card = {
      title: 'Add checks to demo',
      context: 'An agent asks.',
      options: [{ ...option, label: 'Add checks' }, option],
    };
    const by = 'token:orchestrator';
    const status = async () => {
      const response = await d.adminFetch('/api/v1/status');
      const body = await expectJson(response, 200);
      return body.approvals.unfiledDecisions;
    };
    const action = {
      type: /** @type {const} */ ('add_checks'),
      project: 'p_demo',
      commands: [['npm', 'test']],
      source: 'AGENTS.md',
    };
    const proposal = await approvals.createDecision(
      {
        ...card,
        options: [{ ...option, label: 'Add checks', action }, option],
      },
      { by, proposal: true }
    );
    const waiting = await status();
    assert.deepEqual(waiting, ['main']);
    const question = await approvals.createDecision(card, { by });
    const filed = await status();
    assert.deepEqual(filed, []);
    for (const { ref } of [proposal, question]) {
      await approvals.cancel(ref, { by: 'test' });
    }
    await kv.delete('orchestrator', 'unfiledDecision');
  });

  it('requires authentication over TCP and rejects bad bearer tokens', async () => {
    const anonymous = await d.httpFetch('/api/v1/status');
    const body = await expectJson(anonymous, 401);
    assert.equal(body.error.code, 'E_UNAUTHENTICATED');
    const bad = await d.httpFetch('/api/v1/status', {
      token: 'vsp_t_nope_aaaaaaaaaaaaaaaaaaaaaaaa',
    });
    await expectJson(bad, 401);
    const malformed = await d.httpFetch('/api/v1/status', {
      headers: { authorization: 'Basic abc' },
    });
    await expectJson(malformed, 401);
  });

  it('tells only the unix socket what the daemon runs with', async () => {
    const asked = await d.adminFetch('/api/v1/environment');
    const local = await expectJson(asked, 200);
    assert.equal(local.platform, process.platform);
    assert.equal(local.home, d.home);
    // Without an agent user, the daemon looks at no home.
    assert.equal(local.foreignEntries, null);
    const created = await d.adminFetch('/api/v1/tokens', {
      method: 'POST',
      body: { label: 'remote admin', role: 'admin' },
    });
    const { token } = await expectJson(created, 201);
    const remote = await d.httpFetch('/api/v1/environment', { token });
    const denied = await expectJson(remote, 403);
    assert.equal(denied.error.code, 'E_FORBIDDEN');
  });

  it('enforces roles: observers read, only admins mutate', async () => {
    const created = await d.adminFetch('/api/v1/tokens', {
      method: 'POST',
      body: { label: 'viewer', role: 'observer' },
    });
    const { token } = await expectJson(created, 201);
    const read = await d.httpFetch('/api/v1/queue', { token });
    const catalog = await d.httpFetch('/api/v1/mcp-servers', { token });
    await expectJson(catalog, 403);
    await expectJson(read, 200);
    const write = await d.httpFetch('/api/v1/queue/clear', {
      token,
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    const denied = await expectJson(write, 403);
    assert.equal(denied.error.code, 'E_FORBIDDEN');
    const audit = await d.httpFetch('/api/v1/audit', { token });
    await expectJson(audit, 403);

    const nodeToken = await d.services.tokens.create({
      label: 'sat',
      role: 'node',
    });
    const nodeRead = await d.httpFetch('/api/v1/queue', {
      token: nodeToken.token,
    });
    await expectJson(nodeRead, 403);
  });

  it('lets an orchestrator token enqueue and reply but not administer', async () => {
    await d.services.projects.create({
      name: 'api-demo',
      sourceKind: 'path',
      source: '/srv/api-demo',
    });
    const { token } = await d.services.tokens.create({
      label: 'orch',
      role: 'orchestrator',
    });
    const enqueue = await d.httpFetch('/api/v1/queue', {
      token,
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        project: 'api-demo',
        title: 'from orch',
        prompt: 'p',
      }),
    });
    const job = await expectJson(enqueue, 201);
    assert.equal(job.createdBy, 'token:orch');
    const cancel = await d.httpFetch(`/api/v1/jobs/${job.id}/cancel`, {
      token,
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    await expectJson(cancel, 403);
    const push = await d.httpFetch(`/api/v1/jobs/${job.id}/push`, {
      token,
      method: 'POST',
    });
    await expectJson(push, 403);
    const queued = await d.adminFetch(`/api/v1/jobs/${job.id}/push`, {
      method: 'POST',
    });
    await expectJson(queued, 409);
    const board = await d.httpFetch('/api/v1/board', {
      token,
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'busy' }),
    });
    const boardBody = await expectJson(board, 200);
    assert.equal(boardBody.updatedBy, 'token:orch');
    const read = await d.httpFetch('/api/v1/board', { token });
    const readBody = await expectJson(read, 200);
    assert.equal(readBody.text, 'busy');
    assert.deepEqual(readBody.sections, [], 'a whole board has no sections');
  });

  it('refuses an orchestrator job while someone limited waits for an answer', async () => {
    for (const name of ['theirs', 'other']) {
      await d.services.projects.create({
        name,
        sourceKind: 'path',
        source: `/srv/${name}`,
      });
    }
    const person = await d.services.people.create({
      name: 'Limited',
      roles: ['member'],
      permissions: { actions: ['request'], projects: ['theirs'] },
    });
    const { token } = await d.services.tokens.create({
      label: 'orch-limited',
      role: 'orchestrator',
    });
    /**
     * @param {string} [project] - Where the job runs
     * @returns {Promise<Response>}
     */
    const enqueue = project =>
      d.httpFetch('/api/v1/queue', {
        token,
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ project, title: 'work', prompt: 'p' }),
      });
    const asked = await d.services.requests.post({
      text: 'queue a deploy in other',
      source: 'chat',
      chatKind: 'dm',
      personId: person.id,
      fromLabel: 'Limited via Telegram DM',
    });

    const around = await enqueue('other');
    const refused = await expectJson(around, 403);
    assert.match(refused.error.message, new RegExp(asked.id));
    assert.match(refused.error.message, /queue_enqueue/);
    const nowhere = await enqueue();
    await expectJson(nowhere, 400);
    const allowed = await enqueue('theirs');
    await expectJson(allowed, 201);

    await d.services.requests.close(asked.id, { by: 'test' });
    const own = await enqueue('other');
    await expectJson(own, 201);
  });

  it('refuses names in destructive project and person requests', async () => {
    const project = await d.services.projects.create({
      name: 'by-id',
      sourceKind: 'path',
      source: d.home,
    });
    const person = await d.services.people.create({
      name: 'ById',
      aliases: ['ByAlias'],
    });
    for (const path of [
      'projects/by-id',
      'people/ById',
      'people/ByAlias/identities/telegram/42',
    ]) {
      const response = await d.adminFetch(`/api/v1/${path}`, {
        method: 'DELETE',
      });
      await expectJson(response, 404);
    }
    for (const path of ['queue/clear', 'jobs/delete']) {
      const response = await d.adminFetch(`/api/v1/${path}`, {
        method: 'POST',
        body: {
          project: project.name,
          ...(path === 'jobs/delete' ? { all: true } : {}),
        },
      });
      await expectJson(response, 404);
    }
    await d.services.people.remove(person.id);
    await d.services.projects.remove(project.id);
  });

  it('drives the queue over REST', async () => {
    const nowhere = await d.adminFetch('/api/v1/projects', {
      method: 'POST',
      body: { name: 'q', sourceKind: 'path', source: '/does/not/exist' },
    });
    const refused = await expectJson(nowhere, 400);
    assert.match(refused.error.message, /is not a folder on this machine/);
    await using folder = await tempDirectory('project-');
    const added = await d.adminFetch('/api/v1/projects', {
      method: 'POST',
      body: { name: 'q', sourceKind: 'path', source: folder.path },
    });
    const q = await expectJson(added, 201);
    const repointed = await d.adminFetch('/api/v1/projects/q', {
      method: 'PATCH',
      body: { source: '/does/not/exist' },
    });
    await expectJson(repointed, 400);
    /** @type {string[]} */
    const ids = [];
    for (const title of ['one', 'two', 'three']) {
      const response = await d.adminFetch('/api/v1/queue', {
        method: 'POST',
        body: { project: 'q', title, prompt: title },
      });
      const job = await expectJson(response, 201);
      ids.push(job.id);
    }
    const moved = await d.adminFetch(`/api/v1/jobs/${ids[2]}/move`, {
      method: 'POST',
      body: { to: 'top' },
    });
    await expectJson(moved, 200);
    const model = await d.adminFetch(`/api/v1/jobs/${ids[0]}/model`, {
      method: 'POST',
      body: { provider: 'ollama', model: 'qwen3:8b' },
    });
    await expectJson(model, 200);
    const priority = await d.adminFetch(`/api/v1/jobs/${ids[0]}/priority`, {
      method: 'POST',
      body: { priority: 5 },
    });
    await expectJson(priority, 200);
    const parked = await d.adminFetch(`/api/v1/jobs/${ids[1]}/park`, {
      method: 'POST',
    });
    const parkedJob = await expectJson(parked, 200);
    assert.equal(parkedJob.state, 'parked');
    const queue = await d.adminFetch('/api/v1/queue?project=q&state=queued');
    const listed = await expectJson(queue, 200);
    assert.deepEqual(
      listed.jobs.map((/** @type {any} */ job) => job.title),
      ['one', 'three']
    );
    const first = await d.adminFetch('/api/v1/queue?project=q&limit=1');
    const head = await expectJson(first, 200);
    assert.equal(head.total, 3);
    assert.equal(head.waiting, 2);
    assert.ok(head.next);
    const mismatch = await d.adminFetch(
      `/api/v1/queue?project=q&state=queued&after=${head.next}`
    );
    await expectJson(mismatch, 400);
    await d.services.queue.park(ids[0], { by: 'cli' });
    const continued = await d.adminFetch(
      `/api/v1/queue?project=q&limit=1&after=${head.next}`
    );
    const shifted = await expectJson(continued, 200);
    assert.equal(shifted.jobs[0].id, ids[2]);
    await d.services.queue.resume(ids[0], { by: 'cli' });
    const following = await d.adminFetch(
      `/api/v1/queue?project=q&limit=2&after=${head.next}`
    );
    const rest = await expectJson(following, 200);
    assert.deepEqual(
      rest.jobs.map((/** @type {any} */ job) => job.id),
      [ids[2], ids[1]]
    );
    assert.equal(rest.next, null);
    const preview = await d.adminFetch('/api/v1/queue/clear', {
      method: 'POST',
      body: { project: q.id, preview: true },
    });
    const snapshot = await expectJson(preview, 200);
    assert.equal(snapshot.count, 2);
    const resumed = await d.adminFetch(`/api/v1/jobs/${ids[1]}/resume`, {
      method: 'POST',
    });
    await expectJson(resumed, 200);
    const stale = await d.adminFetch('/api/v1/queue/clear', {
      method: 'POST',
      body: { project: q.id, expected: snapshot.expected },
    });
    await expectJson(stale, 409);
    const cleared = await d.adminFetch('/api/v1/queue/clear', {
      method: 'POST',
      body: { project: q.id },
    });
    const result = await expectJson(cleared, 200);
    assert.equal(result.cancelled, 3);
    const job = await d.adminFetch(`/api/v1/jobs/${ids[0]}`);
    const detail = await expectJson(job, 200);
    assert.equal(detail.state, 'cancelled');
    const retry = await d.adminFetch(`/api/v1/jobs/${ids[0]}/retry`, {
      method: 'POST',
    });
    await expectJson(retry, 200);
    const conflict = await d.adminFetch(`/api/v1/jobs/${ids[0]}/resume`, {
      method: 'POST',
    });
    const conflictBody = await expectJson(conflict, 409);
    assert.equal(conflictBody.error.code, 'E_CONFLICT');
    const missing = await d.adminFetch('/api/v1/jobs/j_missing');
    await expectJson(missing, 404);
    const audit = await d.adminFetch('/api/v1/audit?action=queue.clear');
    const entries = await expectJson(audit, 200);
    assert.equal(entries.entries[0].actor, 'cli');
    assert.equal(entries.entries[0].via, 'socket');
  });

  it('pages, reruns and deletes finished jobs over REST', async () => {
    const history = await d.services.projects.create({
      name: 'hist',
      sourceKind: 'path',
      source: d.home,
    });
    /** @type {string[]} */
    const ids = [];
    for (const title of ['a', 'b', 'c']) {
      const job = await d.services.queue.enqueue(
        { project: 'hist', title, prompt: title },
        { by: 'test' }
      );
      ids.push(job.id);
    }
    await d.services.queue.clear({ project: 'hist' }, { by: 'test' });

    const first = await d.adminFetch(
      '/api/v1/jobs?project=hist&state=cancelled&limit=2'
    );
    const page = await expectJson(first, 200);
    assert.deepEqual(
      page.jobs.map((/** @type {any} */ job) => job.id),
      [ids[2], ids[1]]
    );
    assert.equal(page.total, 3);
    assert.equal(page.offset, 0);
    const both = await d.adminFetch(
      `/api/v1/jobs?before=${ids[1]}&after=${ids[0]}`
    );
    await expectJson(both, 400);
    const searched = await d.adminFetch(
      `/api/v1/jobs?project=hist&q=${encodeURIComponent(` ${ids[1]?.toLowerCase()} `)}`
    );
    const found = await expectJson(searched, 200);
    assert.deepEqual(
      found.jobs.map((/** @type {any} */ job) => job.id),
      [ids[1]]
    );
    assert.equal(found.total, 1);
    const queueSearch = await d.adminFetch(
      `/api/v1/queue?state=cancelled&q=${ids[2]}`
    );
    const inQueue = await expectJson(queueSearch, 200);
    assert.deepEqual(
      inQueue.jobs.map((/** @type {any} */ job) => job.id),
      [ids[2]]
    );
    const long = await d.adminFetch(`/api/v1/jobs?q=${'x'.repeat(201)}`);
    await expectJson(long, 400);

    const observer = await d.services.tokens.create({
      label: 'hist-viewer',
      role: 'observer',
    });
    const orchestrator = await d.services.tokens.create({
      label: 'hist-orch',
      role: 'orchestrator',
    });
    const deniedAgain = await d.httpFetch(`/api/v1/jobs/${ids[0]}/run-again`, {
      token: observer.token,
      method: 'POST',
    });
    await expectJson(deniedAgain, 403);
    const resumed = await d.adminFetch(`/api/v1/jobs/${ids[2]}/run-again`, {
      method: 'POST',
    });
    const restored = await expectJson(resumed, 200);
    assert.equal(restored.mode, 'resumed');
    assert.equal(restored.job.id, ids[2]);
    await d.services.queue.cancel(restored.job.id, { by: 'test' });
    const watched = await d.httpFetch(`/api/v1/jobs/${ids[0]}/rerun`, {
      token: observer.token,
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    await expectJson(watched, 403);
    const batch = crypto.randomUUID();
    const rerun = await d.httpFetch(`/api/v1/jobs/${ids[0]}/rerun`, {
      token: orchestrator.token,
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-vespiary-batch': `${batch}/3`,
      },
      body: '{}',
    });
    const copy = await expectJson(rerun, 201);
    assert.equal(copy.metadata.rerunOf, ids[0]);
    assert.equal(copy.createdBy, 'token:hist-orch');
    const again = await d.adminFetch(`/api/v1/jobs/${copy.id}/rerun`, {
      method: 'POST',
    });
    await expectJson(again, 409);
    const extra = await d.adminFetch(`/api/v1/jobs/${ids[1]}/rerun`, {
      method: 'POST',
      body: { prompt: 'something else' },
    });
    await expectJson(extra, 400);

    const notAdmin = await d.httpFetch(`/api/v1/jobs/${ids[0]}`, {
      token: orchestrator.token,
      method: 'DELETE',
    });
    await expectJson(notAdmin, 403);
    const queued = await d.adminFetch(`/api/v1/jobs/${copy.id}`, {
      method: 'DELETE',
    });
    await expectJson(queued, 409);
    const one = await d.adminFetch(`/api/v1/jobs/${ids[0]}`, {
      method: 'DELETE',
    });
    const deleted = await expectJson(one, 200);
    assert.deepEqual(deleted.ids, [ids[0]]);
    const gone = await d.adminFetch(`/api/v1/jobs/${ids[0]}`);
    await expectJson(gone, 404);

    const invalid = await d.adminFetch('/api/v1/jobs/delete', {
      method: 'POST',
      body: { all: true, state: 'queued' },
    });
    await expectJson(invalid, 400);
    const empty = await d.adminFetch('/api/v1/jobs/delete', {
      method: 'POST',
      body: {},
    });
    await expectJson(empty, 400);
    const preview = await d.adminFetch('/api/v1/jobs/delete', {
      method: 'POST',
      body: { all: true, project: history.id, q: ids[1], preview: true },
    });
    const match = await expectJson(preview, 200);
    assert.equal(match.count, 1);
    const reviewed = await d.services.jobs.get(ids[1]);
    assert.deepEqual(match.items, [
      { title: reviewed.title, detail: reviewed.state },
    ]);
    const bulk = await d.adminFetch('/api/v1/jobs/delete', {
      method: 'POST',
      body: { all: true, project: history.id },
    });
    const removed = await expectJson(bulk, 200);
    assert.equal(removed.deleted, 2);
    const left = await d.services.jobs.list({ project: 'hist' });
    assert.deepEqual(
      left.map(job => job.id),
      [copy.id],
      'the queued rerun stays'
    );
    const audit = await d.adminFetch('/api/v1/audit?action=jobs.delete');
    const entries = await expectJson(audit, 200);
    assert.equal(entries.entries[0].data.deleted, 2);
    assert.equal(entries.entries[0].data.scope, 'matching');
    assert.equal(entries.entries[0].target, history.id);
    const single = await d.services.audit.list({ action: 'job.delete' });
    assert.equal(single[0]?.target, ids[0]);
    const repeated = await d.services.audit.list({ action: 'job.run-again' });
    assert.equal(repeated[0]?.data.mode, 'resumed');
    assert.equal(repeated[0]?.target, ids[2]);
    const reran = await d.services.audit.list({ action: 'job.rerun' });
    assert.equal(reran[0]?.data.rerunOf, ids[0]);
    assert.deepEqual(reran[0]?.data.batch, { id: batch, requested: 3 });
    await d.services.queue.clear({ project: 'hist' }, { by: 'test' });
  });

  it('deletes only the previewed text matches and audits explicit ids separately', async () => {
    const project = await d.services.projects.create({
      name: 'filtered-history',
      sourceKind: 'path',
      source: d.home,
    });
    const ids = [];
    for (const title of ['match 100%', 'match 1000']) {
      const job = await d.services.queue.enqueue(
        { project: project.id, title, prompt: title },
        { by: 'test' }
      );
      ids.push(job.id);
    }
    await d.services.queue.clear({ project: project.id }, { by: 'test' });
    const filter = {
      all: true,
      project: project.id,
      state: 'cancelled',
      q: '100%',
    };
    /**
     * @param {object} body - Deletion request
     * @returns {Promise<Response>}
     */
    const post = body =>
      d.adminFetch('/api/v1/jobs/delete', { method: 'POST', body });
    const preview = await post({ ...filter, preview: true });
    const snapshot = await expectJson(preview, 200);
    assert.equal(snapshot.count, 1);
    const mismatch = await post({
      ...filter,
      q: 'match',
      expected: snapshot.expected,
    });
    await expectJson(mismatch, 409);
    const matched = await post({ ...filter, expected: snapshot.expected });
    const removed = await expectJson(matched, 200);
    assert.deepEqual(removed.ids, [ids[0]]);
    const selected = await post({ ids: [ids[1]] });
    const picked = await expectJson(selected, 200);
    assert.deepEqual(picked.ids, [ids[1]]);
    const entries = await d.services.audit.list({ action: 'jobs.delete' });
    assert.ok(
      entries.some(
        e =>
          e.data.scope === 'matching' &&
          e.data.q === '100%' &&
          e.data.deleted === 1
      )
    );
    const item = entries.find(e => e.data.scope === 'selected');
    assert.deepEqual(item?.data.selected, [ids[1]]);
    assert.equal(item?.data.deleted, 1);
  });

  it('validates bodies and queries with zod', async () => {
    const bad = await d.adminFetch('/api/v1/queue', {
      method: 'POST',
      body: { project: 'q' },
    });
    const body = await expectJson(bad, 400);
    assert.equal(body.error.code, 'E_INVALID');
    assert.ok(Array.isArray(body.error.details));
    const badJson = await d.adminFetch('/api/v1/queue', {
      method: 'POST',
      body: '{nope',
    });
    await expectJson(badJson, 400);
    const badQuery = await d.adminFetch('/api/v1/queue?state=sideways');
    await expectJson(badQuery, 400);
    const unknown = await d.adminFetch('/api/v1/nope');
    const notFound = await expectJson(unknown, 404);
    assert.equal(notFound.error.code, 'E_NOT_FOUND');
  });

  it('lets an account use a secret added by hand, whatever its category', async () => {
    const added = await d.adminFetch('/api/v1/secrets', {
      method: 'POST',
      body: { kind: 'runner-environment', value: 'sk-added' },
    });
    const { ref, label } = await expectJson(added, 201);
    assert.equal(label, '');
    const used = await d.services.accounts.create({
      provider: 'codex',
      label: 'by-hand',
      authKind: 'api_key',
      secret: ref,
    });
    assert.equal(used.secret.set, true);
    await d.services.accounts.remove(used.id);
  });

  it('patches settings with If-Match concurrency and keeps secrets out of responses', async () => {
    const initial = await d.adminFetch('/api/v1/settings/messaging');
    const entry = await expectJson(initial, 200);
    assert.equal(initial.headers.get('etag'), `"${entry.version}"`);
    const review = await acknowledge(d, 'telegram');
    const patched = await d.adminFetch('/api/v1/settings/messaging', {
      method: 'PATCH',
      headers: { 'if-match': `"${entry.version}"` },
      body: {
        ...review,
        channels: [
          {
            id: 'tg',
            platform: 'telegram',
            secrets: { botToken: '999:topsecret' },
          },
        ],
      },
    });
    const updated = await expectJson(patched, 200);
    assert.match(updated.value.channels[0].secrets.botToken, /^secret:/);
    const stale = await d.adminFetch('/api/v1/settings/messaging', {
      method: 'PATCH',
      headers: { 'if-match': `"${entry.version}"` },
      body: { rateLimit: { perHour: 1 } },
    });
    await expectJson(stale, 409);
    const all = await d.adminFetch('/api/v1/settings');
    const text = await all.text();
    assert.equal(text.includes('topsecret'), false);
    const secrets = await d.adminFetch('/api/v1/secrets');
    const secretsText = await secrets.text();
    assert.equal(secretsText.includes('topsecret'), false);
    assert.match(secretsText, /"fingerprint":"[0-9a-f]{8}"/);
    const auditResponse = await d.adminFetch(
      '/api/v1/audit?action=settings.update'
    );
    const auditText = await auditResponse.text();
    assert.equal(auditText.includes('topsecret'), false);
    const schema = await d.adminFetch('/api/v1/settings/schema');
    const schemaBody = await expectJson(schema, 200);
    assert.equal(schemaBody.sections.swarm.type, 'object');
    assert.ok(schemaBody.managers.open.includes('requests'));
    assert.ok(schemaBody.managers.owners.includes('cluster'));
    const multi = await d.adminFetch('/api/v1/settings', {
      method: 'PATCH',
      body: { swarm: { maxAttempts: 4 }, instance: { name: 'hive' } },
    });
    const multiBody = await expectJson(multi, 200);
    assert.equal(multiBody.sections.instance.value.name, 'hive');
    const replaced = await d.adminFetch('/api/v1/settings/swarm', {
      method: 'PUT',
      body: { maxConcurrentJobs: 1 },
    });
    const replacedBody = await expectJson(replaced, 200);
    assert.equal(replacedBody.value.maxAttempts, 3);
  });

  it('never returns account credentials and returns the API token only once', async () => {
    const review = await acknowledge(d, 'codex');
    const created = await d.adminFetch('/api/v1/accounts', {
      method: 'POST',
      body: {
        ...review,
        provider: 'codex',
        label: 'rest',
        authKind: 'api_key',
        secret: 'sk-should-not-leak',
      },
    });
    const account = await expectJson(created, 201);
    assert.equal(account.secret.set, true);
    const list = await d.adminFetch('/api/v1/accounts');
    const listText = await list.text();
    assert.equal(listText.includes('sk-should-not-leak'), false);
    const test = await d.adminFetch(`/api/v1/accounts/${account.id}/test`, {
      method: 'POST',
    });
    await expectJson(test, 503);

    const token = await d.adminFetch('/api/v1/tokens', {
      method: 'POST',
      body: { label: 'once', role: 'observer', ttlSec: 3600 },
    });
    const tokenBody = await expectJson(token, 201);
    assert.equal(token.headers.get('cache-control'), 'no-store');
    const tokens = await d.adminFetch('/api/v1/tokens');
    const tokensText = await tokens.text();
    assert.equal(tokensText.includes(tokenBody.token), false);
    const revoke = await d.adminFetch(`/api/v1/tokens/${tokenBody.id}`, {
      method: 'DELETE',
    });
    assert.equal(revoke.status, 204);
    const revokedUse = await d.httpFetch('/api/v1/status', {
      token: tokenBody.token,
    });
    await expectJson(revokedUse, 401);
  });

  it('requires a different principal for socket and token requests', async () => {
    const path = '/api/v1/approvals';
    const body = { kind: 'deploy', summary: 'Deploy' };
    const socket = await d.adminFetch(path, { method: 'POST', body });
    const other = await expectJson(socket, 201);
    for (const action of ['approve', 'deny']) {
      const refused = await d.adminFetch(`${path}/${other.ref}/${action}`, {
        method: 'POST',
        body: { confirm: other.ref },
      });
      await expectJson(refused, 403);
    }
    for (const role of /** @type {const} */ ([
      'agent',
      'orchestrator',
      'admin',
      'admin',
    ])) {
      const { token } = await d.services.tokens.create({ role, label: 'cli' });
      const asked = await d.httpFetch(path, {
        token,
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      const own = await expectJson(asked, 201);
      for (const ref of [own.ref, other.ref]) {
        const response = await d.httpFetch(`${path}/${ref}/approve`, {
          token,
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ confirm: ref }),
        });
        const allowed = role === 'admin' && ref !== own.ref;
        await expectJson(response, allowed ? 200 : 403);
      }
      if (role === 'admin') {
        other.ref = own.ref;
      }
    }
    const audit = await d.services.audit.list({ action: 'approval.approve' });
    assert.equal(audit[0]?.data.selfApproved, undefined);
  });

  it('lets the CLI approve a request from an agent token', async () => {
    const { token } = await d.services.tokens.create({
      label: 'worker',
      role: 'agent',
    });
    const asked = await d.httpFetch('/api/v1/approvals', {
      token,
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'deploy', summary: 'Deploy' }),
    });
    const { ref } = await expectJson(asked, 201);
    const response = await d.adminFetch(`/api/v1/approvals/${ref}/approve`, {
      method: 'POST',
    });
    const approved = await expectJson(response, 200);
    assert.equal(approved.state, 'approved');
  });

  for (const action of ['reply', 'close', 'reopen']) {
    it(`honors an orchestrator claim on request ${action}`, async () => {
      const credentials = await d.services.tokens.create({
        label: 'second',
        role: 'orchestrator',
        scope: 'orchestrator:second',
      });
      const request = await d.services.requests.post({
        source: 'mcp',
        fromLabel: 'worker',
        text: 'Question for main',
      });
      if (action === 'reopen') {
        await d.services.requests.close(request.id, { by: 'main' });
      }
      const name = `orchestrator.claim:request:${request.id}`;
      const { acquired, lease } = await d.services.leases.acquire(
        name,
        'main',
        60_000
      );
      assert.ok(acquired && lease);
      const path = `/api/v1/requests/${request.id}/${action}`;
      const options = {
        token: credentials.token,
        method: 'POST',
        ...(action === 'reply' && {
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ text: 'Answer' }),
        }),
      };
      const original = await d.services.requests.get(request.id);
      const denied = await d.httpFetch(path, options);
      const conflict = await expectJson(denied, 409);
      assert.match(conflict.error.message, /handled by orchestrator main/);
      const unchanged = await d.services.requests.get(request.id);
      assert.deepEqual(unchanged, original);

      await d.services.leases.release(name, 'main', lease.epoch);
      const accepted = await d.httpFetch(path, options);
      await expectJson(accepted, action === 'reply' ? 201 : 200);
    });
  }

  it('handles requests, approvals and people', async () => {
    const posted = await d.adminFetch('/api/v1/requests', {
      method: 'POST',
      body: { text: 'hello orchestrator' },
    });
    const request = await expectJson(posted, 201);
    assert.equal(request.source, 'cli');
    const replied = await d.adminFetch(`/api/v1/requests/${request.id}/reply`, {
      method: 'POST',
      body: { text: 'hi', close: true },
    });
    await expectJson(replied, 201);
    const fetched = await d.adminFetch(`/api/v1/requests/${request.id}`);
    const withReplies = await expectJson(fetched, 200);
    assert.equal(withReplies.status, 'closed');
    assert.equal(withReplies.closedBy, 'cli');
    const blocked = await d.adminFetch(`/api/v1/requests/${request.id}/reply`, {
      method: 'POST',
      body: { text: 'another reply' },
    });
    const conflict = await expectJson(blocked, 409);
    assert.equal(
      conflict.error.message,
      'the request is closed. An admin or orchestrator can reopen it before you reply'
    );
    const reopened = await d.adminFetch(
      `/api/v1/requests/${request.id}/reopen`,
      { method: 'POST' }
    );
    const reopenedBody = await expectJson(reopened, 200);
    assert.equal(reopenedBody.status, 'open');
    const again = await d.adminFetch(`/api/v1/requests/${request.id}/reopen`, {
      method: 'POST',
    });
    await expectJson(again, 409);

    const job = await d.services.queue.enqueue(
      { project: 'api-demo', title: 't', prompt: 'p' },
      { by: 'test' }
    );
    const other = await d.services.queue.enqueue(
      { project: 'api-demo', title: 'u', prompt: 'p' },
      { by: 'test' }
    );
    const { token } = await d.services.tokens.create({
      label: 'worker',
      role: 'agent',
      scope: `job:${job.id}`,
    });
    const agentPost = (
      /** @type {string} */ path,
      /** @type {unknown} */ body
    ) =>
      d.httpFetch(path, {
        token,
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    for (const path of [
      '/api/v1/requests',
      '/api/v1/people',
      '/api/v1/settings',
      '/api/v1/jobs',
      '/api/v1/events',
    ]) {
      const denied = await d.httpFetch(path, { token });
      await expectJson(denied, 403);
    }
    const ownJob = await d.httpFetch(`/api/v1/jobs/${job.id}`, { token });
    await expectJson(ownJob, 200);
    const otherJob = await d.httpFetch(`/api/v1/jobs/${other.id}/result`, {
      token,
    });
    await expectJson(otherJob, 403);
    const loud = await agentPost('/api/v1/requests', {
      text: 'me first',
      priority: 1000,
    });
    const loudBody = await expectJson(loud, 201);
    assert.equal(loudBody.priority, 0);
    const misattributed = await agentPost('/api/v1/approvals', {
      kind: 'shell',
      summary: 'x',
      jobId: other.id,
    });
    await expectJson(misattributed, 403);
    const reserved = await agentPost('/api/v1/approvals', {
      kind: 'queue.clear',
      summary: 'Fix docs typo',
    });
    await expectJson(reserved, 400);

    const requested = d.daemon.ctx.events.waitFor(
      'approval.requested',
      () => true,
      5000
    );
    const ask = d.httpFetch('/api/v1/approvals?wait=5', {
      token,
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'shell', summary: 'rm -rf build' }),
    });
    const event = await requested;
    const pending = await d.services.approvals.get(String(event?.subjectId));
    const outside = await d.adminFetch('/api/v1/approvals', {
      method: 'POST',
      body: { kind: 'deploy', summary: 'Another request' },
    });
    const another = await expectJson(outside, 201);
    for (const ref of [pending.ref, another.ref]) {
      const refused = await agentPost(`/api/v1/approvals/${ref}/approve`, {
        confirm: ref,
      });
      await expectJson(refused, 403);
    }
    assert.equal(pending.jobId, job.id);
    const approve = await d.adminFetch(
      `/api/v1/approvals/${pending.ref}/approve`,
      { method: 'POST' }
    );
    const approved = await expectJson(approve, 200);
    assert.equal(approved.state, 'approved');
    const answer = await ask;
    const waited = await expectJson(answer, 201);
    assert.equal(waited.state, 'approved');
    assert.equal(waited.decidedBy, 'cli');

    const person = await d.adminFetch('/api/v1/people', {
      method: 'POST',
      body: { name: 'Alice', roles: ['owner'] },
    });
    const alice = await expectJson(person, 201);
    const linked = await d.adminFetch(`/api/v1/people/${alice.id}/identities`, {
      method: 'POST',
      body: { platform: 'telegram', id: '42' },
    });
    const linkedBody = await expectJson(linked, 201);
    assert.deepEqual(linkedBody.identities, { telegram: ['42'] });
    const code = await d.adminFetch(`/api/v1/people/${alice.id}/link-code`, {
      method: 'POST',
      body: {},
    });
    const codeBody = await expectJson(code, 201);
    assert.match(codeBody.code, /^[A-Z2-9]{8}$/);
    const unlinked = await d.adminFetch(
      `/api/v1/people/${alice.id}/identities/telegram/42`,
      { method: 'DELETE' }
    );
    const unlinkedBody = await expectJson(unlinked, 200);
    assert.deepEqual(unlinkedBody.identities, {});
  });

  it('lists an account once when a node also reads its limits', async () => {
    const { accounts, nodes, usageWindows } = d.services;
    const account = await accounts.create({
      provider: 'codex',
      label: 'shared',
      authKind: 'api_key',
      secret: 'sk-shared-0123456789',
    });
    await usageWindows.record({
      provider: 'codex',
      accountId: account.id,
      windows: [reading(12, 1)],
    });
    await nodes.register({
      id: 'n_reader',
      name: 'reader',
      role: 'satellite',
      version: VERSION,
    });
    await nodes.heartbeat('n_reader', {
      stats: {
        codexLimits: [
          {
            provider: 'codex',
            accountId: account.id,
            label: 'shared',
            windows: [reading(40, 2)],
          },
        ],
      },
    });
    const response = await d.adminFetch('/api/v1/usage/limits');
    const { limits } = await expectJson(response, 200);
    const rows = limits.filter(
      (/** @type {any} */ row) => row.accountId === account.id
    );
    assert.deepEqual(
      rows.map((/** @type {any} */ row) => [
        row.label,
        row.windows[0]?.usedPercent,
      ]),
      [['shared', 40]]
    );
    const other = await accounts.create({
      provider: 'claude',
      label: 'other',
      authKind: 'api_key',
      secret: 'sk-ant-other-0123456789',
    });
    await nodes.heartbeat('n_reader', {
      stats: {
        codexLimits: [account.id, other.id].map(accountId => ({
          provider: 'codex',
          accountId,
          label: 'ahead',
          windows: [{ ...reading(1, 0), observedAt: 9e15 }],
        })),
      },
    });
    // Later than the node's sign of life, which bounds what it read.
    await sleep(5);
    await usageWindows.record({
      provider: 'codex',
      accountId: account.id,
      windows: [{ ...reading(77, 0), observedAt: Date.now() }],
    });
    await usageWindows.record({
      provider: 'claude',
      accountId: other.id,
      windows: [reading(55, 1)],
    });
    const later = await d.adminFetch('/api/v1/usage/limits');
    const current = await expectJson(later, 200);
    const percent = (/** @type {string} */ id) =>
      current.limits
        .filter((/** @type {any} */ row) => row.accountId === id)
        .map((/** @type {any} */ row) => [
          row.provider,
          row.windows[0]?.usedPercent,
        ]);
    const shared = percent(account.id);
    assert.deepEqual(shared, [['codex', 77]]);
    const foreign = percent(other.id);
    assert.deepEqual(foreign, [
      ['claude', 55],
      ['codex', 1],
    ]);
    await accounts.remove(other.id);
    await nodes.remove('n_reader', { by: 'test' });
    await accounts.remove(account.id);
  });

  it('reports usage, nodes and job files', async () => {
    await d.services.usage.record({
      provider: 'codex',
      model: 'm',
      role: 'swarm',
      inputTokens: 10,
    });
    const usage = await d.adminFetch('/api/v1/usage?by=model&since=1d');
    const usageBody = await expectJson(usage, 200);
    assert.equal(usageBody.rows[0].key, 'm');
    const badSince = await d.adminFetch('/api/v1/usage?since=yesterday-ish');
    await expectJson(badSince, 400);
    await d.services.usageWindows.record({
      provider: 'codex',
      accountId: null,
      windows: [
        {
          kind: 'session',
          usedPercent: 12,
          resetsAt: null,
          windowMinutes: 300,
          observedAt: 1,
        },
      ],
    });
    const limits = await d.adminFetch('/api/v1/usage/limits');
    const limitsBody = await expectJson(limits, 200);
    const reported = limitsBody.limits.find(
      (/** @type {any} */ entry) =>
        entry.provider === 'codex' && entry.label === null
    );
    assert.equal(reported?.windows[0].usedPercent, 12);
    for (const unreported of limitsBody.limits.filter(
      (/** @type {any} */ entry) =>
        entry.provider === 'codex' && entry.label !== null
    )) {
      assert.deepEqual(unreported.windows, []);
    }
    const nodes = await d.adminFetch('/api/v1/nodes');
    const nodesBody = await expectJson(nodes, 200);
    assert.equal(nodesBody.nodes.length, 1);
    const nodeId = nodesBody.nodes[0].id;
    const drain = await d.adminFetch(`/api/v1/nodes/${nodeId}/drain`, {
      method: 'POST',
    });
    const drained = await expectJson(drain, 200);
    assert.equal(drained.draining, true);
    const undrain = await d.adminFetch(`/api/v1/nodes/${nodeId}/undrain`, {
      method: 'POST',
    });
    await expectJson(undrain, 200);
    await d.services.projects.create({
      name: 'files',
      sourceKind: 'path',
      source: '/srv/files',
    });
    const created = await d.services.queue.enqueue(
      { project: 'files', title: 'f', prompt: 'p' },
      { by: 'test' }
    );
    const jobs = await d.adminFetch('/api/v1/jobs?project=files&limit=1');
    const jobsBody = await expectJson(jobs, 200);
    const jobId = jobsBody.jobs[0].id;
    assert.equal(jobId, created.id);
    waitingForMemory.add(d.services);
    try {
      const queued = await d.adminFetch(`/api/v1/jobs/${jobId}`);
      const detail = await expectJson(queued, 200);
      assert.equal(detail.resources.waitingForMemory, true);
      assert.equal(detail.resources.memoryMax, null);
      assert.equal(detail.resources.tasksMax, null);
    } finally {
      waitingForMemory.delete(d.services);
    }
    const output = await d.adminFetch(`/api/v1/jobs/${jobId}/output?tail=5`);
    assert.equal(output.status, 200);
    const outputText = await output.text();
    assert.equal(outputText, '');
    const path = d.services.jobs.files(jobId).output;
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, 'ø\n\nlast');
    const page = await d.adminFetch(
      `/api/v1/jobs/${jobId}/output?paged=1&tail=1`
    );
    const newest = await expectJson(page, 200);
    assert.equal(newest.text, 'last');
    assert.equal(newest.next, 4);
    const previous = await d.adminFetch(
      `/api/v1/jobs/${jobId}/output?before=${newest.next}`
    );
    const older = await expectJson(previous, 200);
    assert.equal(older.text, 'ø\n\n');
    assert.equal(older.next, 0);
    const result = await d.adminFetch(`/api/v1/jobs/${jobId}/result`);
    await expectJson(result, 404);
    const jobUsage = await d.adminFetch(`/api/v1/jobs/${jobId}/usage`);
    const jobUsageBody = await expectJson(jobUsage, 200);
    assert.equal(jobUsageBody.totals.records, 0);
  });

  it('names the invalid time bound in usage and logs queries', async () => {
    for (const path of ['usage', 'logs']) {
      for (const bound of ['since', 'until']) {
        const response = await d.adminFetch(`/api/v1/${path}?${bound}=bad`);
        const body = await expectJson(response, 400);
        assert.match(
          JSON.stringify(body),
          new RegExp(`\\b${bound} must be ms`)
        );
      }
    }
  });

  it('reports a memory wait only when both eligible satellites are blocked', async () => {
    await d.services.projects.create({
      name: 'remote',
      sourceKind: 'git',
      source: 'https://example.org/demo.git',
    });
    const job = await d.services.queue.enqueue(
      { project: 'remote', title: 'build', prompt: 'p', labels: ['builder'] },
      { by: 'test' }
    );
    for (const id of ['n_big', 'n_small']) {
      await d.services.nodes.register({
        id,
        name: id,
        role: 'satellite',
        version: '0.3.0',
        capabilities: ['agents'],
        labels: ['builder'],
      });
    }
    await d.services.nodes.heartbeat('n_small', {
      stats: { waitingForMemory: true },
    });
    for (const waiting of [false, true, false]) {
      await d.services.nodes.heartbeat('n_big', {
        stats: { waitingForMemory: waiting },
      });
      const response = await d.adminFetch(`/api/v1/jobs/${job.id}`);
      const detail = await expectJson(response, 200);
      assert.equal(detail.resources.waitingForMemory, waiting);
    }
  });
});
