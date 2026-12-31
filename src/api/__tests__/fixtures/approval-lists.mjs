import { KV, OAUTH_SCOPE_PREFIX } from '#api/auth/oauth/constants.mjs';
import { DAY_MS } from '#core/constants.mjs';
import { newApprovalRef } from '#core/ids.mjs';
import { landingDecision } from '#git/queue/landing-decision.mjs';
import { readLane, saveLane } from '#git/queue/state.mjs';
import * as constants from '#services/constants.mjs';

import { testSession } from '../../auth/__tests__/session-case.mjs';

/** @import { Entry } from '#git/queue/types.d.ts' */
/** @import { Project } from '#services/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { buildApi } from '#test/in-process-api.mjs' */

/** @typedef {Awaited<ReturnType<typeof buildApi>>} Api */
/** @typedef {Record<string, string>} Headers */
/** @typedef {Awaited<ReturnType<typeof addCallers>>} Callers */

/** Every kind with a row in the table of answers, and two without one. */
export const EVERY_KIND = [
  'gate',
  constants.GATE_OWNER_KIND,
  'request',
  'mcp-server',
  'unsigned-skill',
  constants.MCP_CONFIRM_KIND,
  constants.QUEUE_CLEAR_KIND,
  constants.ISSUE_WRITE_KIND,
  constants.RUNNER_JOB_KIND,
  constants.SOURCE_WRITE_KIND,
  constants.NODE_FILES_FETCH_KIND,
  constants.NODE_FILES_PUT_KIND,
  constants.SYSTEM_UPDATE_KIND,
  'approval',
  'review-cap',
  'land',
  'shell',
  'packages.install',
];

/** Kinds that a yes changes more or less with, by what they carry. */
const VARIANTS = /** @type {const} */ ([
  [constants.MCP_CONFIRM_KIND, { owner: true }],
  [constants.QUEUE_CLEAR_KIND, { owner: true }],
  ['mcp-server', { tool: 'search' }],
  // An edit that shows no change can only be denied.
  ['gate', { scope: 'job', tool: 'Edit', path: '/srv/a' }],
  ['approval', { options: ['cancel'], choices: ['cancel'] }],
]);

const STATES = /** @type {const} */ ([
  'approved',
  'denied',
  'expired',
  'cancelled',
]);

/**
 * @param {Api} api - The API
 * @param {string} name - Its name
 * @returns {Promise<Project>} A project with a merge queue
 */
export const addProject = ({ services }, name) =>
  services.projects.create({
    name,
    sourceKind: 'git',
    source: `https://example.test/owner/${name}.git`,
    defaultBranch: 'main',
    pushBranches: true,
    providerOverrides: { mergeQueue: { enabled: true } },
  });

/**
 * @param {Api} api - The API
 * @param {string} project - The project
 * @param {string} [by] - Who queues it
 * @returns {Promise<string>} The id of a job that has ended
 */
export const addJob = async ({ services }, project, by = 'cli') => {
  const { id } = await services.queue.enqueue(
    { project, title: 'Work', prompt: 'p' },
    { by }
  );
  await services.queue.cancel(id, { by: 'cli' });

  return id;
};

/**
 * Everybody who reads the lists, each limited in another way.
 *
 * @param {Api} api - The API, with the projects `alpha` and `bravo`
 * @returns {Promise<{ headers: Record<string, Headers>, people: Record<string, string>, tokens: Record<string, string> }>}
 * What each sends, the people's ids and the ids of their tokens
 */
export const addCallers = async ({ services }) => {
  const { groups, people, tokens } = services;
  const approves = await groups.create({
    name: 'Approves',
    permissions: ['approve'],
  });
  /** @type {Record<string, Headers>} */
  const headers = {};
  /** @type {Record<string, string>} */
  const ids = {};
  /** @type {Record<string, string>} */
  const tokenIds = {};

  /** @type {[string, Parameters<typeof people.create>[0]][]} */
  const members = [
    ['owner', { name: 'Olive', roles: ['owner'] }],
    ['second owner', { name: 'Oscar', roles: ['owner'] }],
    ['approver before groups', { name: 'Abe', roles: ['approver'] }],
    [
      'approves in one project',
      { name: 'Ann', groups: [{ group: approves.id, projects: ['alpha'] }] },
    ],
    [
      'sees one project',
      { name: 'Rita', groups: [{ group: 'read', projects: ['alpha'] }] },
    ],
    [
      'in groups with rights',
      {
        name: 'Gina',
        groups: [
          { group: 'write', projects: ['bravo'] },
          { group: approves.id, projects: ['bravo'] },
          { group: 'sre', projects: ['alpha'] },
        ],
      },
    ],
    [
      'manages one project',
      { name: 'Mia', groups: [{ group: 'admin', projects: ['bravo'] }] },
    ],
    [
      'sees every project and manages one',
      {
        name: 'Sam',
        groups: [
          { group: 'read', projects: null },
          { group: 'admin', projects: ['bravo'] },
        ],
      },
    ],
    [
      'lands in one project',
      { name: 'Dev', groups: [{ group: 'developer', projects: ['alpha'] }] },
    ],
    [
      'manages every project',
      { name: 'Max', groups: [{ group: 'admin', projects: null }] },
    ],
    [
      'lost a right',
      { name: 'Lou', groups: [{ group: 'admin', projects: ['alpha'] }] },
    ],
    ['removed', { name: 'Gone', roles: ['owner'] }],
    [
      'in no group any more',
      { name: 'Nora', groups: [{ group: 'admin', projects: ['alpha'] }] },
    ],
  ];

  for (const [who, input] of members) {
    const { id } = await people.create(input);
    const session = await testSession(services, {
      credentialId: `cred-${input.name}`,
      personId: id,
      userLabel: input.name,
    });
    ids[who] = id;
    headers[who] = session.headers;
  }

  for (const [who, person, permissions] of /** @type {const} */ ([
    ['token of the owner', 'owner', ['owner']],
    ['narrow token of the owner', 'owner', ['approve', 'steer']],
    ['token for one project', 'lands in one project', ['approve', 'steer']],
  ])) {
    const made = await tokens.createFor({
      personId: String(ids[person]),
      label: who,
      permissions: [...permissions],
    });
    headers[who] = { authorization: `Bearer ${made.token}` };
    tokenIds[who] = made.id;
  }

  for (const role of /** @type {const} */ ([
    'admin',
    'orchestrator',
    'agent',
    'observer',
  ])) {
    const made = await tokens.create({
      label: role,
      role,
      ...(role === 'agent' && { scope: 'job:j_none' }),
    });
    headers[`${role} token`] = { authorization: `Bearer ${made.token}` };
    tokenIds[`${role} token`] = made.id;
  }

  // Their sessions and cookies stay as they were.
  await people.update(String(ids['lost a right']), {
    groups: [{ group: 'read', projects: ['alpha'] }],
  });
  await people.update(String(ids['in no group any more']), { groups: [] });
  await people.remove(String(ids.removed));

  return { headers, people: ids, tokens: tokenIds };
};

/** An MCP client, as an approval it asked for names it. */
export const SIGNED_IN_CLIENT = `${OAUTH_SCOPE_PREFIX}oc_client`;

/**
 * Signs that client in.
 *
 * @param {Api} api - The API
 * @param {Callers['people']} people - Among them who does
 * @returns {Promise<void>}
 */
export const addClient = ({ services }, people) =>
  services.kv.set(KV.refresh, 'grant', {
    clientId: 'oc_client',
    approvedById: people['lands in one project'],
  });

let count = 0;

/**
 * Stores an approval as some version of Vespiary may have left it.
 *
 * @param {Api} api - The API
 * @param {Record<string, any>} columns - What differs from a pending request
 * @returns {Promise<{ id: string, ref: string }>} Its id and reference
 */
export const addApproval = async ({ store, clock }, columns) => {
  count += 1;
  const now = clock.now();
  const row = {
    id: `ap_${String(count).padStart(22, '0')}`,
    ref: newApprovalRef(6),
    summary: `Request ${count}`,
    requested_by: 'worker',
    state: 'pending',
    created_at: now + count,
    expires_at: now + DAY_MS,
    ...columns,
    detail: JSON.stringify(columns.detail ?? {}),
  };
  const names = Object.keys(row);
  await store.run(
    `INSERT INTO approvals (${names.join(',')}) VALUES (${names.map(() => '?').join(',')})`,
    Object.values(row)
  );

  return { id: row.id, ref: row.ref };
};

/**
 * What every option of a decision may do, some of them in another project or to
 * a job that is gone.
 *
 * @param {string} here - A job of the decision's project
 * @param {string} there - A job of another
 * @returns {Record<string, any>} The detail of a decision
 */
export const optionsOf = (here, there) => ({
  title: 'Next step',
  context: 'How to go on?',
  default: 'Stop',
  options: [
    { label: 'Stop' },
    { label: 'Ask', action: { type: 'request_clarification' } },
    { label: 'Cancel here', action: { type: 'cancel', job: here } },
    { label: 'Cancel there', action: { type: 'cancel', job: there } },
    { label: 'Cancel gone', action: { type: 'cancel', job: 'j_gone' } },
    { label: 'Extend', action: { type: 'extend_review_cap', workItem: here } },
    { label: 'Land', action: { type: 'land', workItem: here, sha: 'a' } },
    { label: 'Checks', action: { type: 'add_checks', project: 'alpha' } },
    { label: 'Terms', action: { type: 'accept_terms', integration: 'x' } },
  ].map(option => ({ consequence: 'Does it.', ...option })),
});

/**
 * Every kind of approval in every place, asked by all sorts of callers, open
 * and closed.
 *
 * @param {Api} api - The API
 * @param {{ people: Record<string, string>, tokens: Record<string, string> }} callers
 * - Who asks
 * @returns {Promise<void>}
 */
export const addEveryKind = async (api, { people, tokens }) => {
  const [alpha, bravo] = await Promise.all(
    ['alpha', 'bravo'].map(name => api.services.projects.get(name))
  );
  const here = await addJob(api, 'alpha');
  const there = await addJob(api, 'bravo');
  await addClient(api, people);
  const askers = [
    null,
    people['approves in one project'],
    people['lands in one project'],
    people.owner,
    tokens['token for one project'],
    tokens['token of the owner'],
    tokens['orchestrator token'],
    't_gone',
    SIGNED_IN_CLIENT,
    `${OAUTH_SCOPE_PREFIX}oc_gone`,
    'worker',
  ];
  const places = [
    { job_id: here },
    { job_id: there },
    { project_id: bravo?.id },
    { job_id: 'j_gone', review_series_id: here },
    { job_id: 'j_gone' },
    {},
  ];
  const wanted = [
    ...EVERY_KIND.map(kind => ({ kind, detail: {} })),
    ...VARIANTS.map(([kind, detail]) => ({ kind, detail })),
    { kind: constants.DECISION_KIND, detail: optionsOf(here, there) },
    { kind: constants.DECISION_KIND, detail: optionsOf(there, here) },
  ];
  let turn = 0;

  for (const { kind, detail } of wanted) {
    for (const place of places) {
      turn += 1;
      await addApproval(api, {
        kind,
        detail,
        ...place,
        requester_id: askers[turn % askers.length],
        escalated_by: turn % 5 ? null : askers[(turn / 5) % askers.length],
        server_filed: turn % 2,
        ...(kind === 'approval' &&
          turn % 2 && { requested_by: 'review-autopilot' }),
        // Some ran out and nobody has marked them yet.
        ...(turn % 13 === 0 && { expires_at: api.clock.now() - 1 }),
      });
    }

    for (const state of STATES) {
      await addApproval(api, {
        kind,
        state,
        project_id: alpha?.id,
        detail: {
          ...detail,
          ...(state === 'cancelled' && { dismissed: true }),
        },
        decided_by: 'person:pe_1',
        decided_via: 'web',
        decided_at: api.clock.now(),
        ...(state === 'approved' && {
          answered: JSON.stringify({ how: 'passkey', person: 'pe_1' }),
        }),
      });
    }
  }
};

/**
 * Work that was tested and waits for somebody to land it.
 *
 * @param {Api} api - The API
 * @param {string} name - A project with a merge queue
 * @param {Partial<Entry>[]} entries - What each piece of work has
 * @returns {Promise<Entry[]>} The work, with the request it waits for
 */
export const addLandings = async (api, name, entries) => {
  const ctx = /** @type {ModuleContext} */ (/** @type {unknown} */ (api));
  const project = await api.services.projects.get(name);
  const before = await readLane(ctx, project);
  const lane = structuredClone(before);

  for (const [index, given] of entries.entries()) {
    const id = await addJob(api, name, given.author);
    const sha = (/** @type {string} */ digit) =>
      `${digit}${(lane.entries.length + index).toString(16)}`.padEnd(40, digit);
    /** @type {Entry} */
    const entry = {
      id,
      head: sha('a'),
      candidate: sha('b'),
      checkedHead: sha('b'),
      checkedBase: 'c'.repeat(40),
      base: 'c'.repeat(40),
      reviewedAt: api.clock.now(),
      review: `review-${id}`,
      priority: 0,
      depends: [],
      state: 'needs decision',
      author: 'cli',
      people: [given.author, given.requester].filter(by => by !== undefined),
      ...given,
    };
    lane.entries.push(entry);
    await landingDecision(ctx, lane, entry);
  }

  await saveLane(ctx, before, lane);

  return lane.entries.slice(before.entries.length);
};

/**
 * Landings in every state that changes who may approve them.
 *
 * @param {Api} api - The API
 * @param {Callers['people']} people - Who had a part in them
 * @returns {Promise<void>}
 */
export const addEveryLanding = async (api, people) => {
  const owner = `person:${people.owner}`;
  const dev = `person:${people['lands in one project']}`;
  const { approvals, projects, settings } = api.services;
  await settings.update('landing', { countOwnApprovals: false });

  for (const name of ['alpha', 'bravo']) {
    const made = await addLandings(api, name, [
      {},
      { author: owner },
      { requester: dev },
      { author: owner, requester: dev },
      // From before the queue kept the names.
      { author: dev, people: undefined },
      { series: 'series' },
      { series: 'series' },
      {},
      {},
    ]);
    const ctx = /** @type {ModuleContext} */ (/** @type {unknown} */ (api));
    const project = await projects.get(name);
    const before = await readLane(ctx, project);
    const next = structuredClone(before);
    const [plain, , , , , , , gone, changed] = made;
    const approved = next.entries.find(({ id }) => id === plain?.id);
    const moved = next.entries.find(({ id }) => id === changed?.id);
    if (approved) {
      const { base, candidate, review } = approved;
      approved.approvals = [
        { by: owner, base, candidate, review, passkey: 'cred-Olive', at: 1 },
        { by: 'person:pe_gone', base, candidate, review, at: 2 },
      ];
    }
    if (moved) {
      moved.head = 'f'.repeat(40);
      moved.review = 'another';
    }
    await saveLane(ctx, before, next);
    await api.store.run('DELETE FROM jobs WHERE id = ?', [String(gone?.id)]);
    // Somebody said no to an earlier round.
    await approvals.dismiss(String(made[5]?.decisionRef), {
      by: 'cli',
      via: 'socket',
      roles: ['owner'],
    });
    await addApproval(api, {
      kind: constants.DECISION_KIND,
      state: 'approved',
      job_id: made[5]?.id,
      decided_by: 'passkey:Laptop',
      decider_person_id: people['second owner'],
      decided_at: api.clock.now(),
      detail: {
        landing: { base: 'main' },
        choice: 'Keep parked',
        options: [{ label: 'Keep parked' }],
      },
    });
  }

  await projects.update(
    'bravo',
    {
      providerOverrides: {
        mergeQueue: { enabled: true },
        rules: { minApprovals: 2 },
      },
    },
    // An owner confirms it.
    { confirmLoosening: async () => {} }
  );
};
