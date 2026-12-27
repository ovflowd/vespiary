import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { GROUPS } from '#access/groups.mjs';
import { fromJson } from '#store/columns.mjs';
import { createProject, createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

import { listensTo, may } from '../permissions.mjs';

/** @import { Membership, Person } from '../types.d.ts' */

/**
 * A person's groups and projects, without what the groups give.
 *
 * @param {Person} person - The person
 * @returns {Pick<Membership, 'group' | 'projects'>[]} The memberships
 */
const memberships = person =>
  person.groups.map(({ group, projects }) => ({ group, projects }));

it('pins what each built-in group allows, so an update gives nobody more', () => {
  assert.deepEqual(
    Object.entries(GROUPS).map(([id, { name, permissions }]) => [
      id,
      name,
      permissions.join(' '),
    ]),
    [
      [
        'owner',
        'Owner',
        'ask request approve queue steer operate manage own land',
      ],
      ['approver', 'Approver (older)', 'ask request approve queue'],
      ['admin', 'Admin', 'ask request approve queue steer operate manage land'],
      ['developer', 'Developer', 'ask request approve queue steer land'],
      ['write', 'Write', 'ask request queue steer'],
      ['sre', 'SRE', 'ask operate'],
      ['triage', 'Triage', 'ask request'],
      ['read', 'Read', 'ask'],
    ]
  );
});

for (const driver of DRIVERS) {
  describe(`groups (${driver})`, () => {
    /** @type {Awaited<ReturnType<typeof createTestServices>>} */
    let t;
    /** @type {{ web: string, api: string }} */
    let ids;
    /** @type {string[]} */
    let revoked;

    beforeEach(async () => {
      t = await createTestServices({ driver });
      const web = await createProject(t.services, 'web');
      const api = await createProject(t.services, 'api');
      ids = { web: web.id, api: api.id };
      revoked = [];
      t.events.onRevocation(key => revoked.push(key));
    });
    afterEach(() => t.cleanup());

    /**
     * What the columns 0.3 reads hold, and the new one.
     *
     * @param {string} id - The person
     * @returns {Promise<{ roles: any, permissions: any, member_of: any }>} The
     * parsed columns
     */
    const columns = async id => {
      const row = await t.store.get(
        'SELECT roles, permissions, member_of FROM people WHERE id = ?',
        [id]
      );

      return {
        roles: fromJson(row?.roles, null),
        permissions: fromJson(row?.permissions, null),
        member_of: fromJson(row?.member_of, null),
      };
    };

    it('are made, renamed, changed and deleted, but not the built-in ones', async () => {
      const { groups } = t.services;
      const made = await groups.create({
        name: 'Reviewers',
        permissions: ['queue', 'approve'],
      });
      assert.equal(made.builtIn, false);
      assert.deepEqual(made.permissions, ['approve', 'queue']);
      const looking = await groups.create({ name: 'Guests', permissions: [] });
      const all = await groups.list();
      assert.deepEqual(
        all.map(({ name }) => name),
        [
          ...Object.values(GROUPS).map(group => group.name),
          'Guests',
          'Reviewers',
        ]
      );
      const renamed = await groups.update(made.id, { name: 'reviewers' });
      assert.equal(renamed.name, 'reviewers');
      assert.deepEqual(renamed.permissions, made.permissions);

      for (const name of ['Reviewers', ' reviewers ']) {
        await assert.rejects(groups.create({ name, permissions: [] }), {
          code: 'E_CONFLICT',
        });
      }

      for (const name of [
        'read',
        'Write',
        'ADMIN',
        'Developer',
        'sre',
        'member',
        'Approver',
      ]) {
        await assert.rejects(groups.create({ name, permissions: [] }), {
          code: 'E_INVALID',
          message: /is reserved: choose another name/,
        });
      }

      await assert.rejects(
        groups.create(
          /** @type {any} */ ({ name: 'Cleaners', permissions: ['jobs'] })
        ),
        { code: 'E_INVALID' }
      );
      await assert.rejects(groups.update('read', { permissions: ['queue'] }), {
        code: 'E_CONFLICT',
        message: /Read is built in/,
      });
      await assert.rejects(groups.remove('owner'), { code: 'E_CONFLICT' });
      await assert.rejects(groups.remove('gr_gone'), { code: 'E_NOT_FOUND' });
      await groups.remove(looking.id);
      await groups.remove(made.id);
      const left = await groups.list();
      assert.equal(left.length, Object.keys(GROUPS).length);
    });

    it('lets one of two concurrent creates have a name', async () => {
      const results = await Promise.allSettled(
        ['Ops', 'ops', 'OPS'].map(name =>
          t.services.groups.create({ name, permissions: [] })
        )
      );
      const made = results.filter(({ status }) => status === 'fulfilled');
      assert.equal(made.length, 1);
    });

    it('add up, each for its own projects', async () => {
      const { groups, people } = t.services;
      const ops = await groups.create({
        name: 'Ops',
        permissions: ['approve', 'queue'],
      });
      const bob = await people.create({
        name: 'Bob',
        groups: [
          { group: 'Read', projects: null },
          { group: 'ops', projects: ['web', ids.web] },
        ],
      });
      assert.deepEqual(memberships(bob), [
        { group: 'read', projects: null },
        { group: ops.id, projects: [ids.web] },
      ]);
      const web = { id: ids.web, name: 'web' };
      const api = { id: ids.api, name: 'api' };
      assert.ok(may(bob, 'approve', { project: web }));
      assert.ok(!may(bob, 'approve', { project: api }));
      assert.ok(!may(bob, 'approve', { project: null }));
      assert.ok(may(bob, 'ask', { project: api }));
      await people.authorize('Bob', 'queue', { project: 'web' });
      await assert.rejects(
        people.authorize('Bob', 'queue', { project: 'api' }),
        {
          code: 'E_FORBIDDEN',
          message:
            /ask; every project \+ approve, queue; projects web; DMs and groups/,
        }
      );
      // All that 0.3 can say of it.
      const stored = await columns(bob.id);
      assert.deepEqual(stored.roles, ['observer']);
      assert.deepEqual(stored.permissions, {
        actions: ['ask'],
        projects: null,
        chats: ['dm', 'group'],
        channels: null,
      });
    });

    it('refuse what they cannot mean', async () => {
      const { groups, people } = t.services;
      await groups.create({ name: 'Ops', permissions: ['queue'] });
      const create = (/** @type {any} */ input) =>
        people.create({ name: 'Bob', ...input });

      for (const [input, message] of /** @type {[any, RegExp][]} */ ([
        [{ groups: [{ group: 'Nobody', projects: null }] }, /unknown group/],
        [
          { groups: [{ group: 'read', projects: ['nope'] }] },
          /unknown project/,
        ],
        // Leaving the projects out must not mean every one of them.
        [{ groups: [{ group: 'read' }] }, /projects/],
        [{ groups: [{ group: 'read', projects: [] }] }, /projects/],
        [{ groups: [{ group: 'approver', projects: null }] }, /already/],
        [
          {
            groups: [
              { group: 'read', projects: ['web'] },
              { group: 'Read', projects: ['api'] },
            ],
          },
          /given twice/,
        ],
        [
          { groups: [{ group: 'read', projects: null }], roles: ['member'] },
          /leave out roles/,
        ],
        [
          {
            groups: [{ group: 'read', projects: null }],
            permissions: { actions: ['queue'] },
          },
          /only limit chats/,
        ],
        [{ permissions: { projects: ['web'] } }, /projects need actions/],
      ])) {
        await assert.rejects(create(input), { code: 'E_INVALID', message });
      }

      const everyone = await people.list();
      assert.deepEqual(everyone, []);
    });

    it('keep an older approver, and take them out for good', async () => {
      const { people } = t.services;
      const ada = await people.create({ name: 'Ada', roles: ['approver'] });
      assert.deepEqual(memberships(ada), [
        { group: 'approver', projects: null },
      ]);
      const narrowed = await people.update(ada.id, {
        groups: [{ group: 'approver', projects: ['web'] }],
      });
      assert.deepEqual(memberships(narrowed), [
        { group: 'approver', projects: [ids.web] },
      ]);
      await people.update(ada.id, {
        groups: [{ group: 'triage', projects: null }],
      });
      await assert.rejects(
        people.update(ada.id, {
          groups: [{ group: 'approver', projects: null }],
        }),
        { code: 'E_INVALID' }
      );
    });

    it('reach everybody in them when they change, and 0.3 too', async () => {
      const { groups, people } = t.services;
      const ops = await groups.create({
        name: 'Ops',
        permissions: ['ask', 'approve'],
      });
      const everywhere = [{ group: ops.id, projects: null }];
      const bob = await people.create({ name: 'Bob', groups: everywhere });
      const olga = await people.create({
        name: 'Olga',
        groups: [{ group: 'owner', projects: null }, ...everywhere],
      });
      await people.create({ name: 'Max' });
      /** @type {string[]} */
      const told = [];
      people.onAccessChange(async id => {
        told.push(id);
      });
      const before = await columns(bob.id);
      assert.deepEqual(before.permissions.actions, ['ask', 'approve']);

      await groups.update(ops.id, { permissions: ['ask'] });
      const changed = await people.get(bob.id);
      assert.deepEqual(changed.groups[0]?.permissions, ['ask']);
      const after = await columns(bob.id);
      assert.deepEqual(after.permissions.actions, ['ask']);
      assert.deepEqual(told.toSorted(), [bob.id, olga.id].toSorted());
      assert.deepEqual(revoked, [`person:${bob.id}`]);
      const owner = await columns(olga.id);
      assert.deepEqual([owner.roles, owner.permissions], [['owner'], null]);
    });

    it('stay while somebody is in them, and the refusal says who', async () => {
      const { groups, people } = t.services;
      const ops = await groups.create({ name: 'Ops', permissions: [] });
      const groupsOfOps = [{ group: ops.id, projects: null }];
      const cleo = await people.create({ name: 'Cleo', groups: groupsOfOps });
      await people.create({ name: 'Bob', groups: groupsOfOps });
      await assert.rejects(groups.remove(ops.id), {
        code: 'E_CONFLICT',
        message: 'Ops is in use: take Bob, Cleo out of it first',
      });
      await people.update(cleo.id, { groups: [] });
      await people.remove(cleo.id);
      await people.update('Bob', { roles: ['member'] });
      await groups.remove(ops.id);
    });

    it('tell older releases no new word, and no approval of the server', async () => {
      const { people } = t.services;
      /** @type {(group: string, projects: string[] | null) => Promise<any>} */
      const stored = async (group, projects) => {
        const { id } = await people.create({
          name: `${group} ${projects}`,
          groups: [{ group, projects }],
        });
        const { roles, permissions } = await columns(id);

        return [roles.join(), permissions?.actions.join(' ') ?? null];
      };

      for (const [group, everywhere, inWeb] of /** @type {const} */ ([
        ['admin', 'ask request queue', 'ask request approve queue'],
        ['developer', 'ask request queue', 'ask request approve queue'],
        ['write', 'ask request queue', 'ask request queue'],
        ['sre', 'ask', 'ask'],
        ['owner', null, 'ask request approve queue'],
      ])) {
        const all = await stored(group, null);
        const some = await stored(group, ['web']);
        assert.deepEqual(
          [all, some],
          [
            [group === 'owner' ? 'owner' : 'observer', everywhere],
            ['observer', inWeb],
          ],
          group
        );
      }
    });

    it('make somebody the owner of some projects only', async () => {
      const { people } = t.services;
      const bob = await people.create({
        name: 'Bob',
        groups: [{ group: 'Owner', projects: ['web'] }],
      });
      assert.deepEqual(memberships(bob), [
        { group: 'owner', projects: [ids.web] },
      ]);
      assert.deepEqual(bob.roles, ['observer']);
      assert.ok(may(bob, 'own', { project: { id: ids.web, name: 'web' } }));
      assert.ok(!may(bob, 'own', { project: { id: ids.api, name: 'api' } }));
      assert.ok(!may(bob, 'own', { project: null }));
    });

    it('keep a name of their own that a built-in one took since', async () => {
      const { groups, people } = t.services;
      const made = await groups.create({
        name: 'Crew',
        permissions: ['queue'],
      });
      // As whoever made it before there was a built-in group of that name.
      await t.store.run('UPDATE access_groups SET name = ? WHERE id = ?', [
        'Developer',
        made.id,
      ]);
      const renamed = await groups.update(made.id, {
        name: 'Developer',
        permissions: ['ask'],
      });
      assert.deepEqual(renamed.permissions, ['ask']);

      for (const [name, group, found] of /** @type {const} */ ([
        ['Bob', 'Developer', made.id],
        ['Ada', 'developer', 'developer'],
        ['Max', made.id, made.id],
      ])) {
        const person = await people.create({
          name,
          groups: [{ group, projects: null }],
        });
        assert.equal(person.groups[0]?.group, found, group);
      }
    });

    it('take a name of their own before a built-in id', async () => {
      const { groups, people } = t.services;
      const made = await groups.create({
        name: 'Crew',
        permissions: ['ask'],
      });
      // As whoever made it before the name was reserved.
      await t.store.run('UPDATE access_groups SET name = ? WHERE id = ?', [
        'sre',
        made.id,
      ]);
      const person = await people.create({
        name: 'Bob',
        groups: [{ group: 'sre', projects: null }],
      });

      assert.equal(person.groups[0]?.group, made.id);
    });

    it('give nobody anything they are not in', async () => {
      const { people } = t.services;
      const bob = await people.create({ name: 'Bob', groups: [] });
      assert.deepEqual(bob.groups, []);

      for (const action of /** @type {const} */ (['ask', 'request'])) {
        assert.ok(!may(bob, action), action);
      }

      await assert.rejects(people.authorize('Bob', 'ask'), {
        message: /allowed: nothing \(in no group\)/,
      });
      const stored = await columns(bob.id);
      assert.deepEqual(stored.permissions.actions, []);
      assert.deepEqual(stored.permissions.projects, []);
    });

    it('do not count once 0.3 changed the person', async () => {
      const { groups, people } = t.services;
      const ops = await groups.create({ name: 'Ops', permissions: ['queue'] });
      await people.create({ name: 'Olga', roles: ['owner'] });
      const eve = await people.create({ name: 'Eve', roles: ['owner'] });
      const bob = await people.create({
        name: 'Bob',
        groups: [
          { group: 'triage', projects: null },
          { group: ops.id, projects: ['web'] },
        ],
      });

      // 0.3 writes every column it knows, changed or not.
      const save = (
        /** @type {string} */ id,
        /** @type {unknown} */ roles,
        /** @type {unknown} */ permissions
      ) =>
        t.store.run(
          'UPDATE people SET description = ?, roles = ?, permissions = ? WHERE id = ?',
          [
            'By 0.3',
            JSON.stringify(roles),
            permissions ? JSON.stringify(permissions) : null,
            id,
          ]
        );
      const kept = await columns(bob.id);
      const { channels, chats, ...rest } = kept.permissions;
      await save(bob.id, kept.roles, { channels, chats, ...rest });
      const untouched = await people.get(bob.id);
      assert.equal(untouched.description, 'By 0.3');
      assert.deepEqual(untouched.groups, bob.groups);

      // `/allow` in 0.3 changes only the list, to one that gives less.
      await save(bob.id, kept.roles, { ...kept.permissions, actions: ['ask'] });
      const limited = await people.get(bob.id);
      assert.deepEqual(memberships(limited), [{ group: null, projects: null }]);
      assert.deepEqual(limited.groups[0]?.permissions, ['ask']);

      await save(eve.id, ['member'], null);
      const demoted = await people.get(eve.id);
      assert.deepEqual(memberships(demoted), [
        { group: 'triage', projects: null },
      ]);
      await save(bob.id, ['approver'], {
        ...rest,
        chats,
        channels,
        actions: [],
      });
      const listed = await people.get(bob.id);
      assert.deepEqual(memberships(listed), [{ group: null, projects: null }]);
      assert.deepEqual(listed.groups[0]?.permissions, []);
      // Nobody is in it any more, so nobody comes back with it either.
      await groups.remove(ops.id);
    });

    it('are left as they are by a form or an import that shows only roles', async () => {
      const { groups, people } = t.services;
      const ops = await groups.create({ name: 'Ops', permissions: ['queue'] });
      const bob = await people.create({
        name: 'Bob',
        groups: [
          { group: 'triage', projects: null },
          { group: ops.id, projects: ['web'] },
        ],
        permissions: { chats: ['dm'] },
      });
      const { roles, permissions } = bob;

      for (const patch of [
        { description: 'Knows the web app' },
        { roles, permissions },
        { permissions: { chats: /** @type {'dm'[]} */ (['dm']) } },
      ]) {
        const saved = await people.update(bob.id, patch);
        assert.deepEqual(saved.groups, bob.groups, JSON.stringify(patch));
        assert.deepEqual(saved.permissions, permissions);
      }

      const open = await people.update(bob.id, { permissions: null });
      assert.deepEqual(open.groups, bob.groups);
      assert.deepEqual(open.permissions?.chats, ['dm', 'group']);
    });

    it('are left as they are by an export that names their projects', async () => {
      const { people, projects } = t.services;
      const bob = await people.create({
        name: 'Bob',
        groups: [{ group: 'triage', projects: ['web', 'api'] }],
      });
      await projects.remove(ids.api);
      assert.deepEqual(bob.permissions?.projects, [ids.web, ids.api]);

      for (const sent of [['web', ids.api], ['web'], [ids.web]]) {
        const saved = await people.update(bob.id, {
          roles: bob.roles,
          permissions: { ...bob.permissions, projects: sent },
        });
        assert.deepEqual(memberships(saved), memberships(bob));
      }

      // Really less than they were shown with, and said with their role.
      const less = await people.update(bob.id, {
        roles: bob.roles,
        permissions: { ...bob.permissions, projects: [] },
      });
      assert.deepEqual(memberships(less), [{ group: null, projects: [] }]);
    });

    it('are not replaced by a list of actions, which could give more later', async () => {
      const { groups, people } = t.services;
      const ops = await groups.create({ name: 'Ops', permissions: ['queue'] });
      const read = { group: 'read', projects: null };

      for (const [name, given, message] of /** @type {const} */ ([
        ['Carol', [{ ...read, projects: ['web'] }], /Carol is in groups/],
        ['Mia', [read, { group: ops.id, projects: null }], /Mia is in groups/],
        ['Off', [], /Off is in no group/],
      ])) {
        const person = await people.create({
          name,
          groups: /** @type {any} */ (given),
        });

        for (const permissions of [
          { ...person.permissions, chats: /** @type {'dm'[]} */ (['dm']) },
          { actions: /** @type {'ask'[]} */ (['ask']), projects: ['web'] },
          { actions: [] },
        ]) {
          await assert.rejects(
            people.update(person.id, { permissions }),
            { code: 'E_INVALID', message },
            name
          );
        }

        const cleared = await people.update(person.id, { permissions: null });
        assert.deepEqual(cleared.groups, person.groups, name);
      }
    });

    it('are not replaced by the role they are shown with, sent back alone', async () => {
      const { people } = t.services;

      for (const [name, groups, message] of /** @type {const} */ ([
        [
          'Carol',
          [{ group: 'read', projects: ['web'] }],
          /Carol is in groups: change those, or leave out the roles/,
        ],
        ['Off', [], /Off is in no group: put them in one, or leave out/],
      ])) {
        const person = await people.create({
          name,
          groups: /** @type {any} */ (groups),
        });
        const { roles, permissions } = person;

        // A page from before groups sends the roles with every change.
        for (const change of [
          { description: 'Knows the web app' },
          { permissions: { chats: /** @type {'dm'[]} */ (['dm']) } },
        ]) {
          for (const sent of [roles, [...roles, ...roles]]) {
            await assert.rejects(
              people.update(person.id, { roles: sent, ...change }),
              { code: 'E_INVALID', message },
              name
            );
          }
        }

        // Named twice, they are still the ones shown with that list.
        const kept = await people.update(person.id, {
          roles: [...roles, ...roles],
          permissions,
        });
        assert.deepEqual(kept, person);

        /** A new role and the list shown with it. */
        const mixed = { roles: [...roles, 'member'], permissions };

        if (person.groups.length === 0) {
          // It gives no action, but would let them read what is in no project.
          await assert.rejects(
            people.update(person.id, /** @type {any} */ (mixed)),
            {
              code: 'E_INVALID',
              message:
                /Off is in no group: put them in one, or give the role without/,
            }
          );
          continue;
        }

        // The list counts, as in 0.3.
        const listed = await people.update(
          person.id,
          /** @type {any} */ (mixed)
        );
        assert.deepEqual(listed.permissions, permissions);
        assert.deepEqual(memberships(listed), [
          { group: null, projects: permissions?.projects },
        ]);
        assert.ok(!may(listed, 'request'), name);
      }
    });

    it('give way to roles, and to a list of actions said with them', async () => {
      const { people } = t.services;
      const mixed = [
        { group: 'read', projects: null },
        { group: 'triage', projects: ['web'] },
      ];
      const bob = await people.create({ name: 'Bob', groups: mixed });
      assert.deepEqual(bob.roles, ['observer']);

      // The very role 0.3 is shown, said on purpose: only that is left.
      const observer = await people.update(bob.id, {
        roles: ['observer'],
        permissions: null,
      });
      assert.deepEqual(memberships(observer), [
        { group: 'read', projects: null },
      ]);
      await people.update(bob.id, { groups: mixed });
      const list = await people.update(bob.id, {
        roles: ['member'],
        permissions: { actions: ['ask'], projects: ['web'] },
      });
      assert.deepEqual(memberships(list), [{ group: null, projects: ['web'] }]);
      const stored = await columns(bob.id);
      assert.equal(stored.member_of, null);
      const limited = await people.update(bob.id, {
        permissions: { chats: ['group'] },
      });
      assert.deepEqual(limited.permissions, {
        ...list.permissions,
        chats: ['group'],
      });
      const cleared = await people.update(bob.id, { permissions: null });
      assert.deepEqual(memberships(cleared), [
        { group: 'triage', projects: null },
      ]);
    });

    it('keep the chats somebody is limited to', async () => {
      const { groups, people } = t.services;
      const ops = await groups.create({ name: 'Ops', permissions: ['queue'] });
      const bob = await people.create({
        name: 'Bob',
        groups: [{ group: ops.id, projects: ['web'] }],
        permissions: { chats: ['dm'], channels: ['wa'] },
      });
      const changes = [
        async () => {},
        () => groups.update(ops.id, { permissions: ['queue', 'ask'] }),
        () =>
          people.update(bob.id, {
            groups: [{ group: 'triage', projects: null }],
          }),
        () => people.update(bob.id, { roles: ['observer'] }),
      ];

      for (const [index, change] of changes.entries()) {
        await change();
        const person = await people.get(bob.id);
        assert.deepEqual(
          [
            /** @type {const} */ ({ chatKind: 'dm', channelId: 'wa' }),
            /** @type {const} */ ({ chatKind: 'group', channelId: 'wa' }),
            /** @type {const} */ ({ chatKind: 'dm', channelId: 'tg' }),
          ].map(chat => listensTo(person, chat)),
          [true, false, false],
          `change ${index}`
        );
      }
    });

    it('keep a deleted project through another change', async () => {
      const { people, projects } = t.services;
      const bob = await people.create({
        name: 'Bob',
        groups: [{ group: 'read', projects: ['web', 'api'] }],
      });
      await projects.remove(ids.api);
      const saved = await people.update(bob.id, {
        groups: [{ group: 'triage', projects: [ids.web, ids.api] }],
      });
      assert.deepEqual(memberships(saved), [
        { group: 'triage', projects: [ids.web, ids.api] },
      ]);
    });

    it('hold the last owner, and end the tokens of a former one', async () => {
      const { people, tokens } = t.services;
      const owner = [{ group: 'owner', projects: null }];
      const ana = await people.create({ name: 'Ana', groups: owner });
      assert.deepEqual(ana.roles, ['owner']);
      const made = await tokens.create({
        label: 'script',
        role: 'admin',
        ownerId: ana.id,
      });
      const triage = [{ group: 'triage', projects: null }];
      await assert.rejects(people.update(ana.id, { groups: triage }), {
        code: 'E_CONFLICT',
        message: /last owner/,
      });
      await people.create({ name: 'Bo', groups: owner });
      await people.update(ana.id, { groups: triage });
      const ended = await tokens.verify(made.token);
      assert.equal(ended, null);
    });

    it('hold the last owner with a passkey, where the dashboard asks', async () => {
      const { people, webSessions } = t.services;
      const ana = await people.create({ name: 'Ana', roles: ['owner'] });
      await people.create({ name: 'Bo', roles: ['owner'] });
      await webSessions.addCredential({
        id: 'cred-ana',
        userLabel: 'laptop',
        personId: ana.id,
        publicKey: new Uint8Array([1]),
      });
      const groups = [{ group: 'triage', projects: null }];
      await assert.rejects(
        people.update(ana.id, { groups }, { keepLastPasskey: true }),
        { code: 'E_CONFLICT', message: /no owner with a passkey/ }
      );
      const demoted = await people.update(ana.id, { groups });
      assert.deepEqual(demoted.roles, ['member']);
    });

    it('decide an approval with the rights of that moment', async () => {
      const { approvals, groups, people, queue } = t.services;
      const ops = await groups.create({
        name: 'Ops',
        permissions: ['approve'],
      });
      const bob = await people.create({
        name: 'Bob',
        groups: [
          { group: 'read', projects: null },
          { group: ops.id, projects: ['web'] },
        ],
      });
      const ask = async (/** @type {string} */ project) => {
        const job = await queue.enqueue(
          { project, title: 'Fix it', prompt: 'p' },
          { by: 'test' }
        );

        return approvals.create({
          kind: 'git.push',
          summary: 'Push',
          requestedBy: 'agent',
          jobId: job.id,
        });
      };
      const first = await ask('web');
      const second = await ask('web');
      const other = await ask('api');
      // What a caller read earlier, or made up, does not count.
      const decision = {
        approve: true,
        by: 'Bob',
        principal: bob.id,
        via: 'web',
        roles: ['owner'],
      };
      const decided = await approvals.decide(first.ref, decision);
      assert.equal(decided.deciderPersonId, bob.id);
      await assert.rejects(approvals.decide(other.ref, decision), {
        code: 'E_FORBIDDEN',
        message: /may not decide approvals for api/,
      });
      await groups.update(ops.id, { permissions: ['ask'] });
      await assert.rejects(approvals.decide(second.ref, decision), {
        code: 'E_FORBIDDEN',
      });
      await people.remove(bob.id);
      await assert.rejects(approvals.decide(second.ref, decision), {
        code: 'E_FORBIDDEN',
        message: /no longer in People/,
      });
    });
  });
}
