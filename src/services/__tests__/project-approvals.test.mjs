import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { GROUPS } from '#access/groups.mjs';
import { DAY_MS } from '#core/constants.mjs';
import { createTestServices, createProject } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

import { mayDecide } from '../approval-decision.mjs';
import { mayChoose } from '../decision-input.mjs';
import { lostApprovers } from '../landing-approvers.mjs';

/** @import { Person, Services } from '../types.d.ts' */

const ALPHA = { id: 'p1', name: 'alpha' };
const BRAVO = { id: 'p2', name: 'bravo' };

/**
 * A person as the store would give them.
 *
 * @param {string} group - A built-in group, or `approver` for the older role
 * @param {string[] | null} [projects] - Where; everywhere without
 * @returns {any} The person
 */
const person = (group, projects = null) =>
  group === 'approver'
    ? { id: group, name: group, roles: ['approver'] }
    : {
        id: group,
        name: group,
        roles: group === 'owner' ? ['owner'] : [],
        groups: [{ group, projects, ...GROUPS[/** @type {'read'} */ (group)] }],
      };

/** Everyone asked, by name; `-alpha` holds their group in alpha alone. */
const PEOPLE = {
  owner: person('owner'),
  admin: person('admin'),
  'admin-alpha': person('admin', ['alpha']),
  developer: person('developer'),
  'developer-alpha': person('developer', ['alpha']),
  write: person('write'),
  sre: person('sre'),
  approver: person('approver'),
};

const EVERY_ADMIN = ['owner', 'admin', 'admin-alpha'];
const EVERY_APPROVER = [
  ...EVERY_ADMIN,
  'developer',
  'developer-alpha',
  'approver',
];

/**
 * What is asked, the project it is about, and who may say yes and no there.
 *
 * @type {[string, string, any, typeof ALPHA | null, string[], string[]?][]}
 */
const REQUIREMENTS = [
  ['an MCP server', 'mcp-server', {}, null, ['owner']],
  ['an unsigned skill', 'unsigned-skill', {}, null, ['owner']],
  ['an owner gate', 'gate.owner', {}, ALPHA, ['owner']],
  ['an issue write', 'issue.write', {}, ALPHA, ['owner']],
  [
    'a confirmation of a change for owners',
    'mcp.confirm',
    { owner: true },
    ALPHA,
    ['owner'],
  ],
  ['a system upgrade', 'updates.system', {}, null, ['owner', 'approver']],
  ['a file from a node', 'node.files.fetch', {}, null, ['owner', 'approver']],
  ['a file to a node', 'node.files.put', {}, ALPHA, ['owner', 'approver']],
  ['a gate of no project', 'gate', {}, null, ['owner', 'approver']],
  [
    'a destructive tool call',
    'mcp.confirm',
    {},
    ALPHA,
    EVERY_ADMIN,
    EVERY_APPROVER,
  ],
  ['a queue clear', 'queue.clear', {}, ALPHA, EVERY_ADMIN, EVERY_APPROVER],
  [
    'a destructive tool call of no project',
    'mcp.confirm',
    {},
    null,
    ['owner', 'admin'],
    ['owner', 'admin', 'approver'],
  ],
  ['a stuck review', 'approval', {}, ALPHA, EVERY_ADMIN],
  ['a review out of rounds', 'review-cap', {}, ALPHA, EVERY_ADMIN],
  ['a landing', 'land', {}, ALPHA, EVERY_APPROVER.slice(0, -1)],
  ['a gate of a project', 'gate', {}, ALPHA, EVERY_APPROVER],
  ["an agent's own kind", 'git.push', {}, ALPHA, EVERY_APPROVER],
  [
    'something of no project',
    'git.push',
    {},
    null,
    ['owner', 'admin', 'approver'],
  ],
];

/**
 * @param {(who: any) => boolean} may - The question
 * @returns {string[]} The names it is true for
 */
const who = may =>
  Object.entries(PEOPLE)
    .filter(([, one]) => may(one))
    .map(([name]) => name)
    .toSorted();

describe('who decides what, by project', () => {
  for (const [what, kind, detail, project, yes, no = yes] of REQUIREMENTS) {
    it(`asks the right people about ${what}`, () => {
      const approval = /** @type {any} */ ({ kind, detail });
      const scope = { project, targets: new Map() };

      assert.deepEqual(
        who(one => mayDecide(one, approval, scope)),
        yes.toSorted()
      );
      assert.deepEqual(
        who(one => mayDecide(one, approval, scope, { approve: false })),
        no.toSorted()
      );
    });
  }

  it('counts a group in its own projects only', () => {
    const approval = /** @type {any} */ ({ kind: 'mcp.confirm', detail: {} });
    const scope = { project: BRAVO, targets: new Map() };

    assert.deepEqual(
      who(one => mayDecide(one, approval, scope)),
      ['admin', 'owner']
    );
  });

  it('asks for the project of the job a choice acts on as well', () => {
    const option = { label: 'Stop it', action: { type: 'cancel', job: 'j1' } };
    const inAlpha = PEOPLE['developer-alpha'];

    assert.equal(
      mayChoose(inAlpha, /** @type {any} */ (option), {
        project: ALPHA,
        target: ALPHA,
      }),
      true
    );
    assert.equal(
      mayChoose(inAlpha, /** @type {any} */ (option), {
        project: ALPHA,
        target: BRAVO,
      }),
      false
    );
    // A job that is gone leaves only who manages every project.
    assert.deepEqual(
      who(one =>
        mayChoose(one, /** @type {any} */ (option), {
          project: ALPHA,
          target: null,
        })
      ),
      ['admin', 'owner']
    );
  });

  it('keeps what changes Vespiary to owners', () => {
    for (const type of [
      'add_checks',
      'connect_channel',
      'reauthorize',
      'accept_terms',
    ]) {
      assert.deepEqual(
        who(one =>
          mayChoose(
            one,
            /** @type {any} */ ({ action: { type } }),
            {
              project: ALPHA,
            }
          )
        ),
        ['owner'],
        type
      );
    }
  });

  it('lets only who may land answer a landing decision', () => {
    for (const option of [
      { label: 'Keep parked' },
      { label: 'Ask', action: { type: 'request_clarification' } },
    ]) {
      assert.deepEqual(
        who(one =>
          mayChoose(one, /** @type {any} */ (option), {
            project: ALPHA,
            landing: true,
          })
        ),
        ['admin', 'admin-alpha', 'developer', 'developer-alpha', 'owner'],
        option.label
      );
    }
  });
});

for (const driver of DRIVERS) {
  describe(`confirmations of a project (${driver})`, () => {
    /** @type {Awaited<ReturnType<typeof createTestServices>>} */
    let t;
    /** @type {Services} */
    let services;
    /** @type {Record<string, Person>} */
    const people = {};
    /** @type {string} */
    let alpha;

    before(async () => {
      t = await createTestServices({ driver });
      ({ services } = t);
      ({ id: alpha } = await createProject(services, 'alpha'));
      await createProject(services, 'bravo');

      for (const [name, group, projects] of /** @type {const} */ ([
        ['lead', 'admin', ['alpha']],
        ['other', 'admin', ['bravo']],
        ['dev', 'developer', ['alpha']],
      ])) {
        people[name] = await services.people.create({
          name,
          groups: [{ group, projects: [...projects] }],
        });
        await services.webSessions.addCredential({
          id: `cred-${name}`,
          userLabel: name,
          personId: people[name].id,
          publicKey: new Uint8Array([1]),
        });
      }
    });

    after(() => t.cleanup());

    /**
     * @param {string} ref - An approval
     * @param {string} name - Who approves it
     * @returns {Promise<unknown>} The decision
     */
    const approveAs = (ref, name) =>
      services.approvals.decide(ref, {
        approve: true,
        by: `person:${people[name]?.id}`,
        principal: people[name]?.id,
        via: 'web',
        roles: [],
      });

    it('takes an owner or admin of the project the call acts on', async () => {
      const filed = await services.approvals.create(
        {
          kind: 'mcp.confirm',
          summary: 'Cancel a job',
          requestedBy: 'token:cli',
        },
        { system: true, projectId: alpha }
      );

      const project = await services.approvals.projectOf(filed);
      assert.deepEqual(project, { id: alpha, name: 'alpha' });
      await assert.rejects(approveAs(filed.ref, 'dev'), {
        code: 'E_FORBIDDEN',
      });
      await assert.rejects(approveAs(filed.ref, 'other'), {
        code: 'E_FORBIDDEN',
      });
      await approveAs(filed.ref, 'lead');
    });

    it('does not count whoever only manages some projects for one of none', async () => {
      const filed = await services.approvals.create(
        { kind: 'queue.clear', summary: 'Clear', requestedBy: 'token:cli' },
        { system: true }
      );

      await assert.rejects(approveAs(filed.ref, 'lead'), {
        code: 'E_FORBIDDEN',
      });
    });

    it('remembers who lost a landing right, in that project alone', async () => {
      await services.people.update(people.dev.id, { groups: [] });
      const now = t.clock.now();
      const lost = await lostApprovers(services.kv, now, alpha);

      assert.deepEqual(
        lost.map(entry => entry.name),
        ['dev']
      );
      const bravo = await services.projects.get('bravo');
      const elsewhere = await lostApprovers(services.kv, now, bravo.id);
      assert.deepEqual(elsewhere, []);
      const later = await lostApprovers(services.kv, now + DAY_MS + 1, alpha);
      assert.deepEqual(later, []);
    });
  });
}
