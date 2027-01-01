import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { startTestDaemon } from '#test/daemon.mjs';
import { routeModules } from '#test/route-modules.mjs';

import { testSession } from '../auth/__tests__/session-case.mjs';

/** @import { TestDaemon } from '#test/types.d.ts' */
/** @import { Approval } from '#services/types.d.ts' */

const ORIGIN = 'https://hive.example';
const BULK = '/api/v1/approvals/bulk-decide';

/** @type {TestDaemon} */
let d;

/** One host per call, so that no rate limit is shared. */
let host = 0;

/** @type {Map<string, Record<string, string>>} */
const sessions = new Map();

/** @type {Record<string, string>} */
const projects = {};

/**
 * @param {string} group - Built-in group
 * @param {string[] | null} held - Its projects, null for every one
 * @returns {Promise<Record<string, string>>} The headers of a new person's
 * passkey session
 */
const personIn = async (group, held) => {
  const name = `${group}-${held?.join('-') ?? 'all'}`;
  const known = sessions.get(name);

  if (known) {
    return known;
  }

  const { id } = await d.services.people.create({
    name,
    groups: [{ group, projects: held }],
  });
  const { headers: signed } = await testSession(d.services, {
    credentialId: `cred-${name}`,
    personId: id,
    userLabel: name,
  });
  const headers = { ...signed, origin: ORIGIN };
  sessions.set(name, headers);

  return headers;
};

/**
 * @param {Record<string, string>} headers - The caller
 * @param {string} url - The path
 * @param {unknown} [body] - A JSON body
 * @returns {Promise<{ status: number, body: any }>} The answer
 */
const post = async (headers, url, body = {}) => {
  host += 1;
  const response = await d.daemon.server.app.inject({
    method: 'POST',
    url,
    remoteAddress: `198.51.${host >> 8}.${host & 255}`,
    headers: { ...headers, 'content-type': 'application/json' },
    payload: JSON.stringify(body),
  });

  return { status: response.statusCode, body: JSON.parse(response.body) };
};

/**
 * @param {Record<string, string>} headers - The caller
 * @param {Approval} approval - The request
 * @returns {Promise<string>} Its state after they tried to dismiss it
 */
const dismissedBy = async (headers, { ref }) => {
  await post(headers, `/api/v1/approvals/${ref}/dismiss`);
  const { state } = await d.services.approvals.get(ref);

  return state;
};

/** How many requests were filed, so that no two are the same. */
let filed = 0;

/**
 * @param {string} project - Project name
 * @returns {Promise<string>} A job there
 */
const jobIn = async project => {
  const job = await d.services.queue.enqueue(
    { project, title: 'Work', prompt: 'p' },
    { by: 'cli' }
  );

  return job.id;
};

/**
 * @param {string} kind - Approval kind
 * @param {string | null} project - Project of its job, if any
 * @param {{ system?: boolean, projectId?: string }} [origin] - Who files it
 * @param {Record<string, unknown>} [detail] - What it says
 * @returns {Promise<Approval>} A pending request
 */
const request = async (kind, project, origin, detail = {}) => {
  filed += 1;
  const summary = `Request ${filed}`;
  let jobId;
  if (project) {
    jobId = await jobIn(project);
  }

  return d.services.approvals.create(
    { kind, summary, requestedBy: 'agent', detail, jobId },
    origin
  );
};

/**
 * @param {string} project - Project name
 * @param {boolean} [owner] - Whether it is for owners
 * @returns {Promise<Approval>} A pending confirmation of a tool call there
 */
const confirmation = (project, owner) =>
  request(
    'mcp.confirm',
    null,
    { system: true, projectId: projects[project] },
    { owner }
  );

/**
 * @param {string} project - Project name
 * @returns {Promise<Approval>} A pending decision about a job there
 */
const decision = async project => {
  const job = await jobIn(project);

  return d.services.approvals.createDecision(
    {
      title: `Proceed ${job}?`,
      context: 'Choose a response.',
      work_ref: job,
      options: [
        { label: 'Yes', consequence: 'Proceed' },
        { label: 'No', consequence: 'Stop' },
      ],
    },
    { by: 'worker' }
  );
};

/**
 * @param {string} project - Project name
 * @returns {Promise<Approval>} A pending request to land work there
 */
const landingRequest = async project => {
  const job = await jobIn(project);
  const sha = 'a'.repeat(40);

  return d.services.approvals.createDecision(
    {
      title: 'Land reviewed work',
      context: 'Land it?',
      work_ref: job,
      options: [
        {
          label: 'Land tested commit',
          consequence: 'Land it.',
          action: { type: 'land', workItem: job, sha },
        },
        { label: 'Keep parked', consequence: 'Leave it.' },
      ],
      default: 'Keep parked',
    },
    {
      by: 'merge-queue',
      landing: {
        key: 'k',
        base: 'main',
        commits: { base: 'b'.repeat(40), head: sha },
        change: null,
        quoted: false,
      },
    }
  );
};

/**
 * @param {Record<string, string>} headers - The caller
 * @param {Approval[]} asked - The requests
 * @returns {Promise<string[]>} Their states, each after they tried to dismiss it
 */
const statesAfter = async (headers, asked) => {
  const states = [];

  for (const approval of asked) {
    const state = await dismissedBy(headers, approval);
    states.push(state);
  }

  return states;
};

before(async () => {
  d = await startTestDaemon({ modules: routeModules() });
  await d.services.settings.update('dashboard', { origins: [ORIGIN] });

  // With a merge queue, as only such a project has work to land.
  for (const name of ['alpha', 'bravo']) {
    const project = await d.services.projects.create({
      name,
      sourceKind: 'git',
      source: `https://git.example/${name}.git`,
      defaultBranch: 'main',
      pushBranches: true,
      providerOverrides: { mergeQueue: { enabled: true } },
    });
    projects[name] = project.id;
  }
});

after(() => d.stop());

describe('Dismissing approvals by role', () => {
  it('lets Write dismiss the decisions of its project and nothing more', async () => {
    const write = await personIn('write', ['alpha']);
    const own = await decision('alpha');
    const other = await decision('bravo');
    const push = await request('git.push', 'alpha');
    const states = await statesAfter(write, [own, other, push]);

    assert.deepEqual(states, ['cancelled', 'pending', 'pending']);
  });

  it('gives a Developer what they could deny, in their project only', async () => {
    const developer = await personIn('developer', ['alpha']);
    const own = await request('git.push', 'alpha');
    const other = await request('git.push', 'bravo');
    const stuck = await request('review-cap', 'alpha', { system: true });
    const loose = await request('gate', null);
    const states = await statesAfter(developer, [own, other, stuck, loose]);

    assert.deepEqual(states, ['cancelled', 'pending', 'pending', 'pending']);
  });

  it("keeps the server's requests from a group held everywhere", async () => {
    const developer = await personIn('developer', null);
    const upgrade = await request('updates.system', null, { system: true });
    const state = await dismissedBy(developer, upgrade);

    assert.equal(state, 'pending');
  });

  it('refuses SRE, who answers nothing', async () => {
    const sre = await personIn('sre', null);
    const asked = await decision('alpha');
    const push = await request('git.push', 'alpha');
    const states = await statesAfter(sre, [asked, push]);

    assert.deepEqual(states, ['pending', 'pending']);
  });

  it('leaves a confirmation to who manages its project, or to an owner', async () => {
    const admin = await personIn('admin', ['alpha']);
    const own = await confirmation('alpha');
    const other = await confirmation('bravo');
    const forOwners = await confirmation('alpha', true);
    const states = await statesAfter(admin, [own, other, forOwners]);

    assert.deepEqual(states, ['cancelled', 'pending', 'pending']);
  });

  it('takes the landing right to dismiss a request to land', async () => {
    const landing = await landingRequest('alpha');
    const write = await personIn('write', ['alpha']);
    const developer = await personIn('developer', ['alpha']);
    const kept = await dismissedBy(write, landing);
    const gone = await dismissedBy(developer, landing);

    assert.deepEqual([kept, gone], ['pending', 'cancelled']);
  });

  it('checks every request of a selection on its own', async () => {
    const developer = await personIn('developer', ['alpha']);
    const own = await request('git.push', 'alpha');
    const other = await request('git.push', 'bravo');
    const { status, body } = await post(developer, BULK, {
      action: 'dismiss',
      ids: [own.ref, other.ref],
    });

    assert.equal(status, 200);
    assert.deepEqual(body.decided, [own.ref]);
    assert.equal(body.skipped.length, 1);
    const kept = await d.services.approvals.get(other.ref);
    assert.equal(kept.state, 'pending');
  });
});

describe('Bulk memory review by role', () => {
  it('stays with global owners for project notes', async () => {
    const imported = await d.adminFetch('/api/v1/memories', {
      method: 'POST',
      body: JSON.stringify({
        action: 'import',
        items: [
          {
            scope: 'project',
            projectId: projects.alpha,
            status: 'pending',
            title: 'Build',
            body: 'Run npm ci first.',
          },
        ],
      }),
    });
    const { ids } = /** @type {{ ids: string[] }} */ (await imported.json());
    const everywhere = await personIn('owner', null);
    const listed = await post(everywhere, '/api/v1/memories', {
      action: 'list',
      id: ids[0],
    });
    const [{ id, revision }] = listed.body.items;
    const targets = [{ id, revision }];

    for (const group of ['admin', 'developer', 'owner']) {
      const held = await personIn(group, ['alpha']);

      for (const action of ['approve', 'reject', 'delete']) {
        const { status } = await post(held, '/api/v1/memories', {
          action,
          targets,
        });
        assert.equal(status, 403, `${group} ${action}`);
      }
    }

    const approved = await post(everywhere, '/api/v1/memories', {
      action: 'approve',
      targets,
    });
    assert.equal(approved.status, 200);
  });
});
