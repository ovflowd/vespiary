import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { GROUPS } from '#access/groups.mjs';

import { assertMayGrant, inPlace, mayGrant } from '../members.mjs';

/** @import { Principal } from '#access/groups.mjs' */
/** @import { Person, Permission } from '../types.d.ts' */

const ALPHA = { id: 'p-alpha', name: 'alpha' };
const BRAVO = { id: 'p-bravo', name: 'bravo' };

/** The groups that can be given, the built-in ones and two of an owner's. */
const GIVEN = {
  ...Object.fromEntries(
    Object.entries(GROUPS).map(([group, { permissions }]) => [
      group,
      permissions,
    ])
  ),
  'gr-approves': /** @type {Permission[]} */ (['ask', 'approve']),
  'gr-asks': /** @type {Permission[]} */ (['ask']),
};

/**
 * @param {string | null} group - The group
 * @param {string[] | null} projects - Where
 * @returns {Person['groups'][number]} A membership of it
 */
const membership = (group, projects) => ({
  group,
  name: group,
  permissions: [
    ...(GIVEN[/** @type {keyof typeof GIVEN} */ (group)] ?? ['ask']),
  ],
  projects,
});

/**
 * @param {string} group - The group
 * @param {string[] | null} projects - Where
 * @returns {Principal} Somebody in it
 */
const inGroup = (group, projects) => ({
  roles: group === 'owner' && !projects ? ['owner'] : ['observer'],
  permissions: null,
  groups: [membership(group, projects)],
});

/**
 * @param {Person['groups']} groups - Their memberships
 * @param {Partial<Person>} [more] - Other fields
 * @returns {Person} A person
 */
const person = (groups, more) =>
  /** @type {Person} */ ({
    id: 'per-1',
    name: 'Bo',
    roles: ['observer'],
    groups,
    ...more,
  });

describe('who may give or take a group', () => {
  const below = [
    'developer',
    'write',
    'sre',
    'triage',
    'read',
    'gr-asks',
    'gr-approves',
    'approver',
  ];
  /** Every group but the ones whose approval reaches the server. */
  const everywhere = below.filter(
    group => !['gr-approves', 'approver'].includes(group)
  );

  for (const [who, actor, expected] of /** @type {const} */ ([
    [
      'an admin of one project',
      inGroup('admin', [ALPHA.id]),
      { alpha: below, bravo: [], every: [] },
    ],
    [
      'an owner of one project',
      inGroup('owner', [ALPHA.id]),
      { alpha: [...below, 'owner', 'admin'], bravo: [], every: [] },
    ],
    [
      'an admin of every project',
      inGroup('admin', null),
      { alpha: below, bravo: below, every: everywhere },
    ],
    [
      'a developer of every project',
      inGroup('developer', null),
      { alpha: [], bravo: [], every: [] },
    ],
  ])) {
    it(`lets ${who} give what they may, and no more`, () => {
      for (const [place, project] of /** @type {const} */ ([
        ['alpha', ALPHA],
        ['bravo', BRAVO],
        ['every', null],
      ])) {
        const allowed = Object.entries(GIVEN)
          .filter(([group, permissions]) =>
            mayGrant(actor, { group, permissions }, project)
          )
          .map(([group]) => group);

        assert.deepEqual(
          allowed.toSorted(),
          [...expected[place]].toSorted(),
          place
        );
      }
    });
  }

  const admin = inGroup('admin', null);
  const developer = membership('developer', [ALPHA.id]);

  /**
   * @param {Person | null} before - As they are
   * @param {Person | null} after - As they would be
   * @returns {() => void} The check
   */
  const change = (before, after) => () =>
    assertMayGrant(admin, { before, after }, [ALPHA, BRAVO]);

  it('leaves an owner and a list from before groups to an owner', () => {
    const owner = person([membership('owner', null)], { roles: ['owner'] });
    const listed = person([membership(null, null)]);

    for (const target of [owner, listed]) {
      // Nothing changes, and it is refused all the same.
      assert.throws(change(target, target), { code: 'E_FORBIDDEN' });
      assert.throws(change(target, null), { code: 'E_FORBIDDEN' });
    }
  });

  it('judges every group in every place a change touches', () => {
    const before = person([developer, membership('admin', [BRAVO.id])]);

    change(before, person([membership('admin', [BRAVO.id])]))();
    assert.throws(change(before, person([developer])), {
      message: 'you may not give or take admin in bravo',
    });
    assert.throws(change(before, null), { code: 'E_FORBIDDEN' });
    assert.throws(change(null, before), { code: 'E_FORBIDDEN' });
  });

  it('sets the groups of one place and leaves the rest', () => {
    const held = person([
      membership('read', null),
      membership('developer', [ALPHA.id, BRAVO.id]),
      membership('sre', [ALPHA.id]),
    ]);

    assert.deepEqual(inPlace(held, ALPHA.id, ['developer', 'triage']), [
      { group: 'read', projects: null },
      { group: 'developer', projects: [BRAVO.id, ALPHA.id] },
      { group: 'triage', projects: [ALPHA.id] },
    ]);
    assert.deepEqual(inPlace(held, null, ['developer']), [
      { group: 'sre', projects: [ALPHA.id] },
      { group: 'developer', projects: null },
    ]);
    assert.throws(() => inPlace(held, ALPHA.id, ['read']), {
      message: 'Bo has read in every project already',
    });
    assert.throws(
      () => inPlace(person([membership(null, null)]), ALPHA.id, []),
      { code: 'E_INVALID' }
    );
  });
});
