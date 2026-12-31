import assert from 'node:assert/strict';
import { it } from 'node:test';

import { isTrusted } from '#messaging/model.mjs';
import { PERSON_ACTIONS } from '#services/constants.mjs';

import { GROUPS, isGranted, isShown } from '../groups.mjs';
import { approvalAction, gainsRights } from '../sensitive.mjs';

/** @import { Membership, PersonPermissions } from '#services/types.d.ts' */
/** @import { Principal } from '../groups.mjs' */

/** Two projects, one somebody may only reach with "every project", and none. */
const PLACES = [
  { id: 'p_web', name: 'web' },
  { id: 'p_api', name: 'api' },
  { id: 'p_other', name: 'other' },
  null,
];

/** @type {[string, readonly Membership['permissions'][number][]][]} */
const KINDS = [
  ['read', GROUPS.read?.permissions ?? []],
  ['triage', GROUPS.triage?.permissions ?? []],
  ['gr_reviewers', ['approve']],
  ['gr_guests', []],
];

/** @type {Membership[][]} */
const SCOPED = KINDS.map(([group, permissions]) =>
  [null, ['p_web'], ['p_api'], ['p_web', 'p_api']].map(projects => ({
    group,
    name: group,
    permissions: [...permissions],
    projects,
    ...(projects && {
      projectNames: projects.map(id => id.replace('p_', '')),
    }),
  }))
);

/**
 * Somebody in some groups.
 *
 * @param {Membership[]} groups - The memberships
 * @returns {Principal} The person
 */
const inGroups = groups => ({ roles: ['observer'], permissions: null, groups });

/**
 * Somebody with a list of actions from before groups, whose projects are
 * names.
 *
 * @param {PersonPermissions['actions']} actions - The actions
 * @param {string[] | null} projects - The projects
 * @returns {Principal} The person
 */
const listed = (actions, projects) => ({
  roles: ['observer'],
  permissions: { actions, projects, chats: ['dm', 'group'], channels: null },
});

/** Everybody in no group, in one or in two, and with a list of their own. */
const EVERYBODY = [
  inGroups([]),
  ...SCOPED.flat().map(one => inGroups([one])),
  ...SCOPED.flatMap((some, index) =>
    some.flatMap(one =>
      SCOPED.slice(index + 1)
        .flat()
        .map(other => inGroups([one, other]))
    )
  ),
  { roles: ['approver'] },
  ...[null, ['web'], ['web', 'api'], []].flatMap(projects => [
    listed(['ask'], projects),
    listed(['approve', 'queue'], projects),
    listed([...PERSON_ACTIONS], projects),
    listed([], projects),
  ]),
];

/**
 * Everything somebody holds, asked one by one.
 *
 * @param {Principal} person - The person
 * @returns {boolean[]} The answers, in one order for everybody
 */
const holds = person => {
  const { groups = [{ projects: person.permissions?.projects ?? null }] } =
    person;

  return [
    groups.length > 0,
    isTrusted(person),
    ...PLACES.flatMap(place => [
      // What the dashboard shows goes by the projects alone.
      groups.some(
        ({ projects }) =>
          projects === null ||
          (place !== null &&
            (projects.includes(place.id) || projects.includes(place.name)))
      ),
      isShown(person, place),
      ...PERSON_ACTIONS.map(action => isGranted(person, action, place)),
    ]),
  ];
};

it('sees everything a change gives somebody, and nothing in what it takes away', () => {
  const all = EVERYBODY.map(person => ({ person, held: holds(person) }));
  let gained = 0;

  for (const before of all) {
    for (const after of all) {
      const expected = after.held.some(
        (has, index) => has && !before.held[index]
      );
      gained += Number(expected);
      assert.equal(
        gainsRights(before.person, after.person),
        expected,
        JSON.stringify([before.person, after.person])
      );
    }
  }

  assert.ok(gained > 1000 && gained < all.length ** 2 - 1000, String(gained));
});

it('counts being an owner, and a role beside a list of actions, on their own', () => {
  const full = { ...listed([...PERSON_ACTIONS], null), roles: ['approver'] };
  const owner = { roles: ['owner'] };
  assert.equal(gainsRights({ roles: ['approver'] }, owner), true);
  assert.equal(gainsRights(owner, full), false);
  assert.equal(
    gainsRights(listed(['ask'], null), {
      ...listed(['ask'], null),
      roles: ['approver'],
    }),
    true
  );
});

it('asks nothing for a role that says less than the groups it replaces', () => {
  const crew = SCOPED[2]?.[0];
  assert.ok(crew);
  /**
   * @param {Membership['permissions']} permissions - What the group allows
   * @returns {Principal} A principal with those permissions.
   */
  const inCrew = permissions => inGroups([{ ...crew, permissions }]);
  assert.equal(
    gainsRights(inCrew(['ask', 'request', 'queue']), { roles: ['member'] }),
    false,
    'a role alone gives what its group does'
  );
  assert.equal(
    gainsRights(inCrew(['ask', 'approve']), {
      ...listed(['ask', 'approve'], null),
      roles: ['approver'],
    }),
    false,
    'a group that approves counts as the role approver'
  );
});

it('counts chats while something is left to see or do there', () => {
  const chats = {
    actions: /** @type {[]} */ ([]),
    projects: null,
    channels: null,
  };
  const guests = SCOPED[3]?.[1];
  assert.ok(guests);
  const quiet = {
    ...inGroups([guests]),
    permissions: { ...chats, chats: /** @type {['group']} */ (['group']) },
  };
  assert.equal(gainsRights(quiet, inGroups([guests])), true);
  assert.equal(gainsRights(inGroups([guests]), quiet), false);
  assert.equal(
    gainsRights(
      { roles: ['observer'], permissions: quiet.permissions },
      listed([], null)
    ),
    false
  );
});

/**
 * What the prompt says of an agent's question about Vespiary itself.
 *
 * @param {string} command - The command, as an approval stores it
 * @returns {string | undefined} The sentence
 */
const question = command =>
  approvalAction(
    { kind: 'gate.owner', ref: 'K7Q2', detail: { command } },
    { approve: true }
  )?.sentence;

it('never shows a character of a command as one the shell reads otherwise', () => {
  // Curly quotes group no words: these are three commands.
  assert.equal(
    question('vespiary people ls “; vespiary people add eve; echo ”'),
    'Let an agent go ahead with “vespiary people ls �; vespiary people add eve; echo �”'
  );
  // An unassigned or private character is no blank between two words.
  assert.equal(
    question('echo a\ue000b'),
    'Let an agent go ahead with “echo a\ue000b”'
  );
});

it('cuts a long command only where that makes the sentence shorter', () => {
  const start = 'vespiary people ls ';
  /**
   * @param {number} length - Of the whole command
   * @returns {string} The sentence for that length.
   */
  const said = length => question(start.padEnd(length, 'x')) ?? '';
  assert.ok(said(306).includes(`“${start.padEnd(306, 'x')}”`), said(306));

  for (const length of [350, 360, 400, 2000]) {
    const whole = `Let an agent go ahead with “${start.padEnd(length, 'x')}”`;
    assert.ok(said(length).length <= whole.length, String(length));
  }

  assert.match(
    said(400),
    /x…” \(and 101 more characters: read the details first\)$/
  );
});
