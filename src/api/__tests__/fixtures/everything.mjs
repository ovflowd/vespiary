import { DAY_MS } from '#core/constants.mjs';
import { newApprovalRef } from '#core/ids.mjs';
import { FOLLOWUP_CLEAN_UPS } from '#services/constants.mjs';

import { testSession } from '../../auth/__tests__/session-case.mjs';

/** @import { buildApi } from '#test/in-process-api.mjs' */

/** @typedef {Awaited<ReturnType<typeof buildApi>>} Api */

/** As many as the settings take besides `main`. */
const MAX_ORCHESTRATORS = 16;

/**
 * An id that sorts in creation order.
 *
 * @param {string} prefix - What it names
 * @param {number} index - Its place
 * @returns {string} The id
 */
export const idAt = (prefix, index) =>
  `${prefix}_${String(index).padStart(26, '0')}`;

/**
 * Inserts rows as some version of Vespiary may have left them.
 *
 * @param {Api} api - The API
 * @param {string} table - The table
 * @param {Record<string, any>[]} rows - The columns of each
 * @returns {Promise<void>}
 */
const insert = async ({ store }, table, rows) => {
  for (const row of rows) {
    const names = Object.keys(row);
    await store.run(
      `INSERT INTO ${table} (${names.join(',')}) VALUES (${names.map(() => '?').join(',')})`,
      Object.values(row)
    );
  }
};

/**
 * Adds an owner and somebody who reads the project `alpha` alone.
 *
 * @param {Api} api - The API
 * @returns {Promise<{ ids: string[], headers: Record<string, Record<string, string>> }>}
 * Their ids, and what the dashboard sends for each
 */
const addReaders = async ({ services }) => {
  /** @type {Record<string, Parameters<typeof services.people.create>[0]>} */
  const readers = {
    owner: { name: 'Olive', roles: ['owner'] },
    'sees one project': {
      name: 'Rita',
      groups: [{ group: 'developer', projects: ['alpha'] }],
    },
  };
  const ids = [];
  /** @type {Record<string, Record<string, string>>} */
  const headers = {};
  for (const [who, input] of Object.entries(readers)) {
    const { id } = await services.people.create(input);
    const session = await testSession(services, {
      credentialId: `cred-${input.name}`,
      personId: id,
      userLabel: input.name,
    });
    ids.push(id);
    headers[who] = session.headers;
  }

  return { ids, headers };
};

/**
 * @param {number} index - A piece of work
 * @returns {Record<string, string>} The columns of its review
 */
const reviewOf = index => ({
  parent_id: idAt('j_work', index),
  review_root: idAt('j_work', index),
});

/**
 * Adds jobs in every state, each second one in `alpha`, and what belongs to
 * them.
 *
 * @param {Api} api - The API
 * @param {number[]} each - The places of the rows
 * @param {(index: number) => string} project - The project of each
 * @returns {Promise<void>}
 */
const addJobs = async (api, each, project) => {
  const now = api.clock.now();
  const ended = { state: 'succeeded', finished_at: now };
  /** @type {Record<string, (index: number) => Record<string, any>>} */
  const kinds = {
    queued: () => ({ state: 'queued' }),
    running: index => ({
      state: 'running',
      lease_node: 'node-0',
      lease_token: `lease-${index}`,
      lease_expires_at: now + DAY_MS,
      started_at: now,
    }),
    work: index => ({
      ...ended,
      mode: 'rw',
      branch: `vespiary/${index}`,
      result_summary: 'Done',
      review_status: 'approved',
      review_data: JSON.stringify({
        policy: 'converge',
        round: 1,
        limit: 5,
        workId: idAt('j_work', index),
        history: [],
      }),
    }),
    review: index => ({ ...ended, kind: 'review', ...reviewOf(index) }),
    waiting: index => ({
      state: 'queued',
      kind: 'review',
      ...reviewOf(index),
    }),
    failed: () => ({ state: 'failed', finished_at: now, error: 'Broke' }),
    parked: () => ({ state: 'parked', finished_at: now, error: 'Broke' }),
  };

  for (const [name, columns] of Object.entries(kinds)) {
    await insert(
      api,
      'jobs',
      each.map(index => ({
        id: idAt(`j_${name}`, index),
        project_id: project(index),
        title: `Work ${index}`,
        prompt: 'p',
        kind: 'agent',
        mode: 'ro',
        provider: 'claude',
        model: 'opus',
        rank: index,
        max_attempts: 2,
        created_by: 'cli',
        created_at: now - 1000 + index,
        updated_at: now,
        ...columns(index),
      }))
    );
  }

  await insert(
    api,
    'job_relations',
    each.map(index => ({
      job_id: idAt('j_review', index),
      related_id: idAt('j_work', index),
      relation: 'reviewOf',
      created_by: 'cli',
      reason: 'r',
      created_at: now,
    }))
  );
  await insert(
    api,
    'job_comments',
    each.map(index => ({
      id: idAt('c', index),
      job_id: idAt('j_work', 1),
      author: 'cli',
      text: 'Hm',
      created_at: now,
    }))
  );
  await insert(
    api,
    'review_followups',
    each.map(index => ({
      id: idAt('fu', index),
      project_id: project(index),
      work_id: idAt('j_work', index),
      review_id: idAt('j_review', index),
      head: 'a'.repeat(40),
      source_digest: `d${index}`,
      fingerprint: `f${index}`,
      finding: JSON.stringify({
        severity: 'minor',
        class: 'other',
        title: `Finding ${index}`,
        summary: 's',
      }),
      reason: 'deferred',
      private_context: 0,
      created_at: now,
      seen_at: now,
      works: '[]',
    }))
  );
};

/**
 * Adds events, readings, usage and what else grows with time.
 *
 * @param {Api} api - The API
 * @param {number[]} each - The places of the rows
 * @param {string} projectId - The project of the checks
 * @returns {Promise<void>}
 */
const addHistory = async (api, each, projectId) => {
  const { eventsLog } = api.services;
  const now = api.clock.now();
  for (const index of each) {
    const job = { kind: 'job', id: idAt('j_work', index) };
    const node = { kind: 'node', id: `node-${index}` };
    await eventsLog.append('alert', {
      subject: index % 4 ? job : node,
      data: { level: 'error', kind: 'job', text: `Failed ${index}` },
    });
    // Few enough for one page of the log, which somebody limited to some
    // projects reads on from.
    const [type, subject] = /** @type {const} */ ([
      ['job.progress', job],
      ['request.posted', { kind: 'request', id: idAt('r_agent', index) }],
      ['approval.created', { kind: 'approval', id: idAt('ap_pending', index) }],
    ])[index % 3];
    await eventsLog.append(type, { subject, data: {} });
  }
  await insert(
    api,
    'samples',
    each.map(index => ({
      id: idAt('s', index),
      subject_kind: index % 2 ? 'node' : 'job',
      subject_id: index % 2 ? 'node-0' : idAt('j_work', 1),
      node_id: 'node-0',
      at: now - index,
      cpu_pct: 1,
      data: '{}',
    }))
  );
  await insert(
    api,
    'usage',
    each.map(index => ({
      id: idAt('u', index),
      job_id: idAt('j_work', index),
      node_id: 'node-0',
      provider: 'claude',
      model: `model-${index}`,
      role: 'swarm',
      input_tokens: 1,
      output_tokens: 1,
      at: now,
    }))
  );
  await insert(
    api,
    'audit',
    each.map(index => ({
      id: idAt('au', index),
      at: now,
      actor: 'cli',
      via: 'socket',
      action: 'job.cancel',
      target: idAt('j_work', index),
      data: '{}',
    }))
  );
  await insert(
    api,
    'check_history',
    each.map(index => ({
      project_id: projectId,
      item: `item-${index}`,
      run: `run-${index}`,
      test: '',
      kind: 'command',
      name: `npm run step ${index}`,
      folder: '',
      node: 'node-0',
      branch: 'main',
      event: '',
      landed: 1,
      at: now,
      duration_ms: 1,
      result: index % 3 ? 'passed' : 'failed',
      failures: index % 3 ? 0 : 1,
    }))
  );
};

/**
 * Adds what people and the orchestrator ask each other.
 *
 * @param {Api} api - The API
 * @param {number[]} each - The places of the rows
 * @param {string[]} people - Who asks
 * @returns {Promise<void>}
 */
const addRequests = async (api, each, people) => {
  const now = api.clock.now();
  for (const waiting of ['agent', 'human', 'none']) {
    await insert(
      api,
      'requests',
      each.map(index => ({
        id: idAt(`r_${waiting}`, index),
        title: `Request ${index}`,
        text: 'x',
        source: index % 3 ? 'web' : 'chat',
        chat_kind: index % 3 ? null : 'dm',
        person_id: people[index % people.length],
        from_label: 'x',
        status: 'open',
        priority: 0,
        created_at: now,
        updated_at: now,
        revision: 1,
        kind: 'question',
        waiting_on: waiting,
      }))
    );
  }
  await insert(
    api,
    'replies',
    each.map(index => ({
      id: idAt('rp', index),
      request_id: idAt('r_agent', index),
      text: 'y',
      by: 'cli',
      at: now,
    }))
  );
  for (const state of ['pending', 'approved']) {
    await insert(
      api,
      'approvals',
      each.map(index => ({
        id: idAt(`ap_${state}`, index),
        ref: newApprovalRef(6),
        kind: 'gate',
        summary: `Approval ${index}`,
        detail: '{}',
        requested_by: 'worker',
        job_id: idAt('j_running', index),
        state,
        created_at: now,
        expires_at: now + DAY_MS,
        ...(state === 'approved' && {
          decided_at: now,
          decided_by: 'cli',
          decided_via: 'cli',
        }),
      }))
    );
  }
  await insert(
    api,
    'web_chat_messages',
    each.map(index => ({
      person_id: people[index % people.length],
      direction: 'out',
      kind: 'notice',
      text: `ℹ️ **error**\nNotice ${index}`,
      parts: '[]',
      created_at: now,
      notification_kind: 'alert',
    }))
  );
};

/**
 * @param {number} index - Which goal
 * @returns {string} Its id
 */
const goalId = index => (index ? idAt('go', index) : 'go_page');

/**
 * Adds `count` tasks of a project, and as many shared boards and goals of it,
 * the first ones `bd_page` and `go_page`. Every task is in a goal, most in the
 * first.
 *
 * @param {Api} api - The API
 * @param {string} projectId - Their project
 * @param {number} count - How many of each
 * @returns {Promise<void>}
 */
const addBoards = async (api, projectId, count) => {
  const each = Array.from({ length: count }, (_, index) => index);
  await insert(
    api,
    'task_goals',
    each.map(index => ({
      id: goalId(index),
      project_id: projectId,
      title: `Goal ${index}`,
      stage: index % 3 ? 'open' : 'draft',
      writers: '[]',
      created_by: 'cli',
      created_at: 1,
      updated_at: index,
    }))
  );
  await insert(
    api,
    'tasks',
    each.map(index => ({
      id: idAt('tk', index),
      project_id: projectId,
      title: `Task ${index}`,
      rank: index,
      stage: index % 3 ? 'open' : 'done',
      state: index % 3 ? 'todo' : 'done',
      writers: '[]',
      created_by: 'cli',
      created_at: 1,
      updated_at: index,
      goal_id: goalId(index % 2 ? index : 0),
      needs: index ? JSON.stringify([idAt('tk', 0)]) : null,
    }))
  );
  await insert(
    api,
    'boards',
    each.map(index => ({
      id: index ? idAt('bd', index) : 'bd_page',
      name: `Board ${index}`,
      owner_id: 'cli',
      shared: 1,
      projects: JSON.stringify([projectId]),
      filter: '{}',
      columns: JSON.stringify([
        { id: 'bc_todo', name: 'To do', states: [] },
        { id: 'bc_done', name: 'Done', states: ['done'] },
      ]),
      created_at: 1,
      updated_at: 1,
    }))
  );
};

/**
 * Fills a new store with `count` rows of whatever the pages list, half of the
 * jobs in the project `alpha`.
 *
 * @param {Api} api - The API over a new store
 * @param {number} count - How many of each
 * @returns {Promise<{ headers: Record<string, Record<string, string>>, projectId: string }>}
 * What each reader sends, and the id of `alpha`
 */
export const fillEverything = async (api, count) => {
  const { services, clock } = api;
  const now = clock.now();
  const each = Array.from({ length: count }, (_, index) => index);

  // One commit instead of thousands, made as the services make theirs. In a
  // store transaction each event is written at once, and its lock, which all
  // test schemas of the database share, is held while the people lock is asked
  // for: a test beside this one then deadlocks.
  return services.people.alone(async () => {
    /** @type {string[]} */
    const projects = [];
    for (const index of each) {
      const project = await services.projects.create({
        name: index ? `project-${index}` : 'alpha',
        sourceKind: 'git',
        source: `https://github.com/owner/project-${index}.git`,
        defaultBranch: 'main',
      });
      projects.push(project.id);
      await services.nodes.register({
        id: `node-${index}`,
        name: `node-${index}`,
        role: index ? 'satellite' : 'standalone',
        version: '1',
        platform: 'linux',
      });
      await services.accounts.create({
        provider: 'claude',
        label: `account-${index}`,
        authKind: 'api_key',
        secret: 'sk-ant-made-up',
      });
      await services.usageWindows.record({
        provider: `provider-${index}`,
        accountId: null,
        windows: [
          {
            kind: 'session',
            usedPercent: 10,
            resetsAt: now + DAY_MS,
            windowMinutes: 300,
            observedAt: now,
          },
        ],
      });
      await services.people.create({ name: `Person ${index}` });
      await services.groups.create({
        name: `Group ${index}`,
        permissions: ['ask'],
      });
      await services.tokens.create({
        label: `token-${index}`,
        role: 'observer',
      });
    }
    const [projectId] = /** @type {[string]} */ (projects);
    const { ids, headers } = await addReaders(api);

    await addJobs(api, each, index =>
      String(projects[index % 2 ? 0 : index % projects.length])
    );
    for (const index of each.filter(position => position % 2 === 0)) {
      await services.kv.set(FOLLOWUP_CLEAN_UPS, projects[index], {
        jobId: idAt('j_queued', index),
        at: now,
      });
    }
    await addHistory(api, each, projectId);
    await addRequests(api, each, ids);
    await addBoards(api, projectId, count);

    const orchestrators = each
      .slice(0, MAX_ORCHESTRATORS)
      .map(index => ({ id: `second-${index}`, enabled: false }));
    await services.settings.update('orchestrator', {
      instances: orchestrators,
    });
    for (const { id } of orchestrators) {
      await services.eventsLog.append('orchestrator.state', {
        data: { orchestratorId: id, state: 'idle' },
      });
    }

    return { headers, projectId };
  });
};
