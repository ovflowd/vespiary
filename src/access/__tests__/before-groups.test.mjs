/**
 * Groups must not change what anybody may do on an install that has none yet.
 * This asks every question the code asks about a person, for every
 * combination of roles, own actions, projects and chat limits, of the code as
 * it is now and of the code before groups (`fixtures/before-groups/`).
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { GROUPS } from '#access/groups.mjs';
import {
  can,
  historyGrants,
  matchesRoles,
  recipientsFor,
} from '#access/index.mjs';
import { assertMayIn, hasAction, rightsOf } from '#api/auth/rights.mjs';
import { isProjectLimited } from '#api/auth/scope/visibility.mjs';
import { guardReply } from '#messaging/direct-message.mjs';
import { isTrusted, mayApprove } from '#messaging/model.mjs';
import { inGroups } from '#services/memberships.mjs';
import {
  describePermissions,
  effectivePermissions,
  listensTo,
  may,
} from '#services/permissions.mjs';
import { readableProjects } from '#services/read-scope.mjs';
import { list } from '#services/web-chat-history.mjs';
import { createProject, createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

import * as beforeAccess from './fixtures/before-groups/access.mjs';
import * as beforeCallers from './fixtures/before-groups/callers.mjs';
import * as beforeHistory from './fixtures/before-groups/chat-history.mjs';
import * as beforePermissions from './fixtures/before-groups/permissions.mjs';

/** @import { Principal, Resource } from '#access/index.mjs' */
/** @import { Auth } from '#api/types.d.ts' */
/** @import { Membership, PersonAction, PersonPermissions, PersonRole, NotificationVisibility, Person } from '#services/types.d.ts' */

/** @typedef {{ roles: string[], permissions: PersonPermissions | null }} Stored */
/** @typedef {[question: string, now: unknown, before: unknown]} Answer */

/** @type {PersonAction[]} */
const ACTIONS = ['ask', 'request', 'approve', 'queue'];
const WEB = { id: 'p_web', name: 'web' };
const API = { id: 'p_api', name: 'api' };

/**
 * Every selection of some items, the empty one included.
 *
 * @template T
 * @param {readonly T[]} items - The items
 * @returns {T[][]} The selections, each in the items' order
 */
const subsets = items =>
  items.reduce(
    (all, item) => [...all, ...all.map(chosen => [...chosen, item])],
    /** @type {T[][]} */ ([[]])
  );

/**
 * What a person's row can hold: every set of roles, a passkey without a person
 * (none) and a role this version does not know among them, each without
 * permissions of their own and with every set of actions in every kind of
 * project list and chat limit.
 *
 * @param {Pick<PersonPermissions, 'chats' | 'channels'>[]} limits - The chat
 * limits to try
 * @param {string[][]} [roleSets] - The role sets to try
 * @returns {Stored[]} The combinations
 */
const people = (limits, roleSets = [...subsets(ROLES), ['someone']]) => {
  const own = subsets(ACTIONS).flatMap(actions =>
    PROJECT_LISTS.flatMap(projects =>
      limits.map(limit => ({ actions, projects, ...limit }))
    )
  );

  return roleSets.flatMap(roles =>
    [null, ...own].map(permissions => ({ roles, permissions }))
  );
};

/** @type {PersonRole[]} */
const ROLES = ['owner', 'approver', 'member', 'observer'];

/** By id, by name, by both, and one that is gone. */
const PROJECT_LISTS = [
  null,
  [],
  [WEB.id],
  [WEB.name],
  [API.name, WEB.id],
  ['p_gone'],
];

/** @type {Pick<PersonPermissions, 'chats' | 'channels'>[]} */
const LIMITS = [
  { chats: ['dm', 'group'], channels: null },
  { chats: ['dm'], channels: null },
  { chats: ['group'], channels: ['wa'] },
  { chats: ['dm', 'group'], channels: [] },
];

const KINDS = [
  'activity',
  'update',
  'approval',
  'request',
  'terms',
  'account',
  'node',
  'job',
  'ci',
  'alert',
  'security',
  'mention',
  'usage',
];
const PERMISSIONS = [
  'project.view',
  'job.view',
  'chat.ask',
  'job.approve',
  'request.answer',
  'settings.edit',
  'integration.manage',
  'node.manage',
  'instance.owner',
  'decision.answer',
  'decision.authorize',
  'nothing.known',
  ...KINDS.map(kind => `notifications.receive:${kind}`),
];

/** @type {(Resource | undefined)[]} */
const RESOURCES = [
  undefined,
  { scope: 'system' },
  { scope: 'project', ...WEB },
  { scope: 'project', ...API },
  { scope: 'project', id: WEB.id },
  { scope: 'project' },
  { scope: 'person', id: 'pe_me' },
  { scope: 'person', id: 'pe_other' },
  { scope: 'person' },
  { scope: 'node', id: 'n_1' },
];

const CHATS = /** @type {const} */ ([
  { chatKind: 'dm', channelId: 'wa' },
  { chatKind: 'group', channelId: 'wa' },
  { chatKind: 'dm', channelId: 'web' },
]);
const PROJECT_SCOPES = [{}, { project: null }, { project: WEB }];
const SCOPES = [
  ...PROJECT_SCOPES,
  { project: API },
  ...CHATS.flatMap(chat =>
    PROJECT_SCOPES.map(scope => ({ ...scope, ...chat }))
  ),
];

/** What is asked of every person, in words made once: there are millions. */
const RESOURCE_QUESTIONS = PERMISSIONS.flatMap(permission =>
  RESOURCES.map(resource => {
    const asked = `${permission} ${JSON.stringify(resource)}`;

    return {
      permission,
      resource,
      can: `can ${asked}`,
      recipients: `recipientsFor ${asked}`,
    };
  })
);
const SCOPE_QUESTIONS = new Map(
  ACTIONS.map(action => [
    action,
    SCOPES.map(scope => ({
      scope,
      asked: `may ${action} ${JSON.stringify(scope)}`,
    })),
  ])
);

/**
 * The person's dashboard session.
 *
 * @param {Principal} person - The person
 * @returns {Auth} The caller
 */
const sessionOf = ({ roles, permissions, ...rest }) => ({
  role: roles.includes('owner') ? 'admin' : 'observer',
  actor: 'passkey:laptop',
  via: 'web',
  personId: 'pe_me',
  personName: 'Me',
  personRoles: roles,
  personPermissions: permissions ?? null,
  ...(rest.groups && { personGroups: [...rest.groups] }),
});

/**
 * What a check says when it refuses.
 *
 * @param {() => void} check - The check
 * @returns {string | null} The refusal, or null when it passes
 */
const refusalOf = check => {
  try {
    check();
  } catch (error) {
    return /** @type {Error} */ (error).message;
  }

  return null;
};

/**
 * The keys of rights there were before groups.
 *
 * @param {ReturnType<typeof beforeCallers.rightsOf>} rights - The rights
 * @returns {unknown} Those keys
 */
const oldRights = ({ admin, actions, projects }) => ({
  admin,
  actions,
  projects,
});

/**
 * Asks every question about a person that needs no store.
 *
 * @param {Principal} person - The person as the code reads them now
 * @param {Stored} stored - The same person as 0.3 read them
 * @returns {Generator<Answer>} Each question with both answers
 */
const answers = function* (person, stored) {
  const now = { ...person, id: 'pe_me' };
  const before = { ...stored, id: 'pe_me' };

  for (const question of RESOURCE_QUESTIONS) {
    const { permission, resource } = question;
    yield [
      question.can,
      can(now, permission, resource),
      beforeAccess.can(before, permission, resource),
    ];

    if (resource) {
      const event = { permission, resource };
      yield [
        question.recipients,
        recipientsFor(event, [now]).length,
        beforeAccess.recipientsFor(event, [before]).length,
      ];
    }
  }

  for (const action of ACTIONS) {
    for (const { scope, asked } of SCOPE_QUESTIONS.get(action) ?? []) {
      yield [
        asked,
        may(now, action, scope),
        beforePermissions.may(before, action, scope),
      ];
    }

    const auth = sessionOf(person);
    const old = sessionOf(stored);
    yield [
      `route ${action}`,
      hasAction(auth, action),
      beforeCallers.hasAction(old, action),
    ];

    for (const project of [WEB, API]) {
      yield [
        `route ${action} in ${project.name}`,
        refusalOf(() => assertMayIn(auth, action, project)),
        refusalOf(() => beforeCallers.assertMayIn(old, action, project)),
      ];
    }
  }

  for (const chat of CHATS) {
    yield [
      `listensTo ${JSON.stringify(chat)}`,
      listensTo(now, chat),
      beforePermissions.listensTo(before, chat),
    ];
  }

  for (const role of [...ROLES, 'admin', 'someone']) {
    yield [
      `role:${role}`,
      matchesRoles(now, [role]),
      beforeAccess.matchesRoles(before, [role]),
    ];
  }

  yield* summaries(now, before);
};

/**
 * Asks for what the code derives from a person's rights as a whole.
 *
 * @param {Principal} now - The person as the code reads them now
 * @param {Stored} before - The same person as 0.3 read them
 * @returns {Generator<Answer>} Each question with both answers
 */
const summaries = function* (now, before) {
  const granted = effectivePermissions(now);
  const grantedBefore = beforePermissions.effectivePermissions(before);
  yield ['effectivePermissions', granted, grantedBefore];
  yield [
    'describePermissions',
    describePermissions(granted),
    beforePermissions.describePermissions(grantedBefore),
  ];
  yield ['isTrusted', isTrusted(now), beforeCallers.isTrusted(before)];
  yield [
    'mayApprove',
    mayApprove(/** @type {any} */ (now)),
    beforeCallers.mayApprove(/** @type {any} */ (before)),
  ];

  const { roles: _roles, ...history } = historyGrants(now);
  const { roles: _old, ...historyBefore } = beforeAccess.historyGrants(before);
  yield ['historyGrants', history, historyBefore];
  yield [
    'rightsOf',
    oldRights(rightsOf(sessionOf(now))),
    oldRights(beforeCallers.rightsOf(sessionOf(before))),
  ];
  yield [
    'isProjectLimited',
    isProjectLimited(sessionOf(now)),
    beforeCallers.isProjectLimited(sessionOf(before)),
  ];
};

/**
 * How many questions were asked about each person already compared.
 *
 * @type {Map<string, number>}
 */
const compared = new Map();

/**
 * Compares both answers to every question about some people. The answers follow
 * from the person and the row alone, so the same ones are compared once: both
 * stores read the same people.
 *
 * @param {Iterable<{ person: Principal, stored: Stored }>} pairs - Each person
 * as read now, with what 0.3 read
 * @returns {{ people: number, questions: number }} How many were compared
 */
const compare = pairs => {
  let count = 0;
  let questions = 0;

  for (const { person, stored } of pairs) {
    count += 1;
    const key = JSON.stringify([person, stored]);
    let asked = compared.get(key);

    if (asked === undefined) {
      asked = 0;

      for (const [question, now, before] of answers(person, stored)) {
        asked += 1;

        if (now !== before) {
          assert.deepEqual(
            now,
            before,
            `${JSON.stringify(stored)}: ${question}`
          );
        }
      }

      compared.set(key, asked);
    }

    questions += asked;
  }

  return { people: count, questions };
};

/** Every project, as the services list them. */
const directory = {
  list: async () => /** @type {any} */ ([WEB, API]),
  find: async (/** @type {string} */ id) =>
    [WEB, API].find(project => project.id === id) ?? null,
};

/** @typedef {NotificationVisibility} Visibility */

/**
 * Every kind of access a stored chat answer can ask for.
 *
 * @type {Visibility[]}
 */
const VISIBILITIES = [
  ...[
    undefined,
    /** @type {const} */ ('job.view'),
    /** @type {const} */ ('job.approve'),
    /** @type {const} */ ('queue'),
    /** @type {const} */ ('notifications.receive:job'),
  ].flatMap(requiredPermission => [
    { requiredPermission },
    { requiredPermission, projectId: WEB.id },
    { requiredPermission, projectId: 'p_gone' },
    { requiredPermission, requiredProjects: [WEB.id] },
    { requiredPermission, requiredProjects: [WEB.id, API.id] },
  ]),
  { ownerOnly: true },
  { requiredRoles: ['owner'] },
  { requiredRoles: ['approver'], projectId: WEB.id },
];

/**
 * Whether the code now lets a private answer go out.
 *
 * @param {Principal} person - The recipient
 * @param {Visibility} visibility - What it needs
 * @param {boolean} deferred - Whether it answers a request
 * @returns {Promise<boolean>} Whether it was sent
 */
const replies = async (person, visibility, deferred) => {
  const config = /** @type {any} */ ({
    id: 'tg',
    platform: 'telegram',
    enabled: true,
    dm: true,
  });
  const runtime = /** @type {any} */ ({ id: 'tg', config, platform: {} });
  const recipient = /** @type {any} */ ({
    ...person,
    id: 'pe_me',
    identities: { telegram: ['1'] },
  });
  let sent = false;
  const deps = /** @type {any} */ ({
    hub: { leading: async () => true, runtime: () => runtime },
    services: {
      people: { get: async () => recipient },
      projects: directory,
      settings: {
        get: async () => ({ channels: [config], web: { enabled: false } }),
      },
      withNotificationLock: async (
        /** @type {string} */ _id,
        /** @type {string[]} */ _projects,
        /** @type {() => Promise<unknown>} */ start
      ) => start(),
    },
  });
  const dispatch = guardReply(deps, {
    person: recipient,
    runtime,
    destination: '1',
    visibility,
    deferred,
  });

  try {
    await dispatch(async () => {
      sent = true;

      return /** @type {any} */ ({ messageId: 'm' });
    });
  } catch (error) {
    assert.equal(/** @type {any} */ (error).code, 'E_FORBIDDEN');
  }

  return sent;
};

/**
 * Whether 0.3 let a private answer go out.
 *
 * @param {Stored} stored - The recipient
 * @param {Visibility} visibility - What it needs
 * @param {boolean} deferred - Whether it answers a request
 * @returns {Promise<boolean>} Whether it was sent
 */
const repliedBefore = async (stored, visibility, deferred) => {
  const { projectId, requiredProjects = [] } = visibility;
  const seen = await beforeCallers.readableProjects(directory, stored);
  const ids = projectId ? [projectId, ...requiredProjects] : requiredProjects;

  return (
    beforePermissions.listensTo(stored, { chatKind: 'dm', channelId: 'tg' }) &&
    beforeCallers.canReceiveReply(
      /** @type {any} */ (stored),
      visibility,
      deferred
    ) &&
    ids.every(id => id !== 'p_gone' && beforeCallers.seesProject(seen, id))
  );
};

describe('people from before groups', () => {
  it('may do exactly what they might', t => {
    const result = compare(
      people(LIMITS).map(stored => ({ person: stored, stored }))
    );
    t.diagnostic(`${result.people} people, ${result.questions} questions`);
    assert.ok(result.people > 6000);
    assert.ok(result.questions > 3_000_000);
  });

  it('read the same projects and get the same private answers', async t => {
    let count = 0;

    for (const stored of people(LIMITS.slice(0, 1))) {
      const now = await readableProjects(directory, stored);
      const before = await beforeCallers.readableProjects(directory, stored);
      assert.deepEqual(now, before, JSON.stringify(stored));

      for (const visibility of VISIBILITIES) {
        for (const deferred of [false, true]) {
          const sent = await replies(stored, visibility, deferred);
          const sentBefore = await repliedBefore(stored, visibility, deferred);
          count += 1;

          if (sent !== sentBefore) {
            assert.equal(
              sent,
              sentBefore,
              JSON.stringify({ stored, visibility, deferred })
            );
          }
        }
      }
    }

    t.diagnostic(`${count} private answers`);
  });
});

/**
 * Stores people the way 0.3 did, which knows nothing of `member_of`.
 *
 * @param {Awaited<ReturnType<typeof createTestServices>>} t - The services
 * @param {Stored[]} everyone - Their roles and permissions
 * @returns {Promise<void>}
 */
const storeAsBefore = async (t, everyone) => {
  for (const [index, { roles, permissions }] of everyone.entries()) {
    await t.store.run(
      `INSERT INTO people (id, name, roles, aliases, description, permissions, identities, prefer_dm, created_at)
       VALUES (?, ?, ?, '[]', '', ?, '{}', 0, ?)`,
      [
        `pe_${index}`,
        `Person ${index}`,
        JSON.stringify(roles),
        permissions && JSON.stringify(permissions),
        index,
      ]
    );
  }
};

for (const driver of DRIVERS) {
  describe(`stored people from before groups (${driver})`, () => {
    it('may do exactly what they might, also once an owner saved them', async t => {
      await using test = await createTestServices({ driver });
      const { kv, people: service } = test.services;
      const everyone = people(LIMITS.slice(0, 2));
      /**
       * Pairs everybody, as the store has them now, with what 0.3 read.
       *
       * @returns {Promise<{ person: Person, stored: Stored }[]>}
       * The pairs, in order
       */
      const pairs = async () => {
        const read = await service.list();
        const byId = new Map(read.map(person => [person.id, person]));

        return everyone.map((stored, index) => {
          const person = byId.get(`pe_${index}`);
          assert.ok(person);

          return { person, stored };
        });
      };

      await kv.transaction(() => storeAsBefore(test, everyone));
      const untouched = await pairs();
      const result = compare(untouched);
      const written = await test.store.get(
        'SELECT COUNT(*) AS n FROM people WHERE member_of IS NOT NULL'
      );
      assert.equal(Number(written?.n), 0);

      await kv.transaction(async () => {
        for (const { person } of untouched) {
          await service.update(person.id, { description: 'Saved' });
        }
      });
      const saved = await pairs();
      compare(saved);

      for (const { person, stored } of saved) {
        assert.equal(person.description, 'Saved');
        assert.deepEqual(person.roles, stored.roles);
        assert.deepEqual(person.permissions, stored.permissions);
      }

      t.diagnostic(
        `${result.people} people, ${result.questions} questions, twice`
      );
    });

    it('get what they got from roles and permissions set as before', async t => {
      await using test = await createTestServices({ driver });
      const { kv, people: service } = test.services;
      await service.create({ name: 'Stays', roles: ['owner'] });
      const { id } = await createProject(test.services, 'web');
      const own = (/** @type {PersonAction[]} */ ...actions) => ({
        actions,
        projects: [id],
        chats: /** @type {('dm' | 'group')[]} */ (['dm', 'group']),
        channels: null,
      });
      const everyone = ROLES.flatMap(role =>
        [null, own('approve'), { ...own('ask', 'queue'), projects: null }].map(
          permissions => ({ roles: [role], permissions })
        )
      );
      /** @type {{ roles?: PersonRole[], permissions?: PersonPermissions | null }[]} */
      const changes = [
        undefined,
        /** @type {PersonRole[]} */ (['member']),
        /** @type {PersonRole[]} */ (['observer']),
        /** @type {PersonRole[]} */ (['approver', 'owner']),
      ].flatMap(roles =>
        [
          undefined,
          null,
          own('approve'),
          { ...own('request'), chats: /** @type {'dm'[]} */ (['dm']) },
        ].map(permissions => ({
          ...(roles && { roles }),
          ...(permissions !== undefined && { permissions }),
        }))
      );
      const cases = everyone.flatMap(stored =>
        changes.map(change => ({ stored, change }))
      );
      await kv.transaction(async () => {
        await storeAsBefore(
          test,
          cases.map(({ stored }) => stored)
        );
        // Twice: the second time they are stored in groups already.
        for (const round of [0, 1]) {
          for (const [index, { stored, change }] of cases.entries()) {
            const person = await service.update(`pe_${index}`, change);
            // How 0.3 merged a change into the row.
            const expected = {
              roles: change.roles ?? stored.roles,
              permissions:
                change.permissions === undefined
                  ? stored.permissions
                  : change.permissions,
            };
            const who = JSON.stringify({ stored, change, round });
            assert.deepEqual(person.roles, expected.roles, who);
            assert.deepEqual(person.permissions, expected.permissions, who);
            compare([{ person, stored: expected }]);
          }
        }
      });
      t.diagnostic(`${cases.length} changes, twice`);
    });
  });
}

/**
 * Every membership in one or two groups, the built-in ones and some an owner
 * could make, for every kind of project list.
 *
 * @returns {Membership[][]} The memberships of one person each, nobody's
 * first
 */
const memberships = () => {
  /** @type {[string, { name: string, permissions: readonly PersonAction[] }][]} */
  const own = [
    [],
    ['approve'],
    ['queue'],
    ['ask', 'approve'],
    ['request', 'queue'],
    [...ACTIONS],
  ].map((permissions, index) => [
    `gr_${index}`,
    { name: `Own ${index}`, permissions: /** @type {any} */ (permissions) },
  ]);
  const single = [...Object.entries(GROUPS), ...own].flatMap(
    ([group, { name, permissions }]) =>
      [null, [WEB.id], [API.id], [WEB.id, API.id]]
        .filter(projects => group !== 'owner' || projects === null)
        .map(projects => ({
          group,
          name,
          permissions: [...permissions],
          projects,
        }))
  );
  const pairs = single.flatMap((one, index) =>
    single
      .slice(index + 1)
      .filter(other => other.group !== one.group)
      .map(other => [one, other])
  );

  return [[], ...single.map(one => [one]), ...pairs];
};

/**
 * What 0.3 allows though somebody is in no group, as its columns cannot say
 * that: it hears them, and lets them sign in and read what belongs to no
 * project. `docs/updates.md` warns of it.
 */
const HEARD_ANYWAY = /^(?:listensTo|role:)|"scope":"person"/;

/**
 * Whether 0.3 allows something that is not allowed now.
 *
 * @param {Answer} answer - A question with both answers
 * @returns {boolean} True when it does
 */
const allowsMore = ([question, now, before]) => {
  if (question === 'isProjectLimited') {
    return before === false && now !== false;
  }

  // A check that passes gives true, one recipient, or no refusal.
  return [true, 1, null].some(passed => before === passed && now !== passed);
};

describe('people in groups, as 0.3 reads them after a downgrade', () => {
  it('may never do more there', async t => {
    let count = 0;
    let questions = 0;

    for (const groups of memberships()) {
      const known = groups.length > 0 ? null : HEARD_ANYWAY;

      for (const limits of [null, LIMITS[2] ?? null]) {
        const { roles, permissions } = inGroups(groups, limits);
        const stored = { roles, permissions };
        const person = { ...stored, groups };
        const who = JSON.stringify({ groups, stored });
        count += 1;

        for (const answer of answers(person, stored)) {
          questions += 1;

          if (allowsMore(answer) && !known?.test(answer[0])) {
            assert.fail(`${who}: ${answer[0]}`);
          }
        }

        for (const visibility of known ? [] : VISIBILITIES) {
          const sentBefore = await repliedBefore(stored, visibility, true);
          const sent = await replies(person, visibility, true);

          if (sentBefore && !sent) {
            assert.fail(`${who}: ${JSON.stringify(visibility)}`);
          }
        }
      }
    }

    t.diagnostic(`${count} people, ${questions} questions`);
    assert.ok(count > 1200);
  });

  it('take a permission and its project from the same group', async () => {
    for (const groups of memberships()) {
      const person = { ...inGroups(groups, null), groups };

      for (const { id, name } of [WEB, API]) {
        const seen = groups.some(
          ({ projects }) => projects === null || projects.includes(id)
        );
        const who = JSON.stringify({ groups, name });
        const resource = /** @type {const} */ ({ scope: 'project', id, name });
        assert.equal(can(person, 'job.view', resource), seen, who);

        for (const [requiredPermission, action] of /** @type {const} */ ([
          ['job.view', null],
          ['job.approve', 'approve'],
          ['queue', 'queue'],
        ])) {
          const answered = await replies(
            person,
            { requiredPermission, projectId: id },
            false
          );
          assert.equal(
            answered,
            seen && (!action || may(person, action, { project: { id, name } })),
            `${who}: ${requiredPermission}`
          );
        }
      }

      for (const action of ACTIONS) {
        for (const project of [WEB, API]) {
          const given = groups.some(
            ({ permissions, projects }) =>
              permissions.includes(action) &&
              (projects === null || projects.includes(project.id))
          );
          assert.equal(
            may(person, action, { project }),
            given,
            JSON.stringify({ groups, action, project })
          );
        }

        const everywhere = groups.some(
          ({ permissions, projects }) =>
            permissions.includes(action) && projects === null
        );
        assert.equal(may(person, action, { project: null }), everywhere);
      }
    }
  });
});

/**
 * Fills one chat thread with an answer of every kind.
 *
 * @param {Awaited<ReturnType<typeof createTestServices>>} t - The services
 * @param {string} personId - Whose thread
 * @param {{ web: string, api: string }} projects - Two project ids
 * @returns {Promise<number>} How many answers it holds
 */
const fillThread = async (t, personId, { web, api }) => {
  const approval = await t.services.approvals.create({
    kind: 'git.push',
    summary: 'Push change',
    requestedBy: 'test',
    timeoutSec: 600,
  });
  const needs = [
    null,
    'job.view',
    'job.approve',
    'queue',
    ...['approval', 'job', 'activity', 'request'].map(
      kind => `notifications.receive:${kind}`
    ),
  ];
  const everyone = { ownerOnly: 0, roles: null };
  const audiences = [
    { ownerOnly: 1, roles: null },
    { ownerOnly: 0, roles: ['owner'] },
    { ownerOnly: 0, roles: ['approver'] },
    { ownerOnly: 0, roles: ['member', 'observer'] },
  ];
  const rows = needs.flatMap(permission =>
    [null, web, api].flatMap(projectId => [
      ...[null, [], [web], [web, api]].flatMap(required =>
        ['text', 'notice', 'approval'].map(kind => ({
          permission,
          projectId,
          required,
          kind,
          audience: everyone,
        }))
      ),
      ...audiences.map(audience => ({
        permission,
        projectId,
        required: [],
        kind: 'notice',
        audience,
      })),
    ])
  );

  for (const [index, row] of rows.entries()) {
    await t.store.run(
      `INSERT INTO web_chat_messages
         (person_id, direction, kind, text, parts, request_id, created_at, owner_only, approval_id, project_id, required_roles, required_projects, notification_kind, required_permission)
       VALUES (?, 'out', ?, ?, '[]', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        personId,
        row.kind,
        `Answer ${index}`,
        row.kind === 'text' ? 'r_1' : null,
        t.clock.now(),
        row.audience.ownerOnly,
        row.kind === 'approval' ? approval.id : null,
        row.projectId,
        row.audience.roles && JSON.stringify(row.audience.roles),
        row.required && JSON.stringify(row.required),
        row.kind === 'text' ? null : 'job',
        row.permission,
      ]
    );
  }

  return rows.length;
};

/**
 * Every message a person may read in a thread.
 *
 * @param {typeof list} read - The code now or before
 * @param {any} deps - Its store and services
 * @param {string} personId - Whose thread
 * @returns {Promise<number[]>} The ids
 */
const readThread = async (read, deps, personId) => {
  /** @type {number[]} */
  const ids = [];

  for (;;) {
    const page = await read(deps, personId, { after: ids.at(-1) ?? 0 });
    ids.push(...page.map(message => message.id));

    if (page.length === 0) {
      return ids;
    }
  }
};

for (const driver of DRIVERS) {
  describe(`chat history from before groups (${driver})`, () => {
    it('shows everybody the same answers', async t => {
      await using test = await createTestServices({ driver });
      const web = await createProject(test.services, 'web');
      const api = await createProject(test.services, 'api');
      const { id } = await test.services.people.create({
        name: 'Me',
        roles: ['owner'],
      });
      const rows = await fillThread(test, id, { web: web.id, api: api.id });
      const ids = new Map([
        [WEB.id, web.id],
        [API.id, api.id],
      ]);
      const some = people(LIMITS.slice(0, 1), [
        ...subsets(ROLES).slice(0, 4),
        ['member'],
        ['observer'],
      ]);
      /** @type {Set<number>} */
      const sizes = new Set();

      for (const { roles, permissions } of some) {
        const stored = {
          id,
          roles,
          permissions: permissions && {
            ...permissions,
            projects:
              permissions.projects?.map(item => ids.get(item) ?? item) ?? null,
          },
        };
        const deps = {
          store: test.store,
          people: { get: async () => stored },
          inbox: async () => ({ items: [] }),
        };
        const now = await readThread(list, deps, id);
        const before = await readThread(beforeHistory.list, deps, id);
        assert.deepEqual(now, before, JSON.stringify({ roles, permissions }));
        sizes.add(now.length);
      }

      t.diagnostic(`${some.length} people, ${rows} answers`);
      assert.ok(sizes.has(0) && sizes.size > 5, 'the threads differ');
    });
  });
}
