import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { GROUPS } from '#access/groups.mjs';

import { requireAction, requireEverywhere } from '../guard.mjs';
import { assertMayIn } from '../rights.mjs';

/** @import { Auth } from '../../types.d.ts' */

/**
 * A session of somebody in one built-in group.
 *
 * @param {string} group - The group
 * @param {string[] | null} [projects] - Its projects, or every one
 * @returns {Auth} The caller
 */
const member = (group, projects = null) => ({
  role: 'observer',
  actor: 'passkey:test',
  via: 'web',
  personRoles: ['observer'],
  personPermissions: null,
  personGroups: [
    {
      group,
      name: group,
      permissions: [...(GROUPS[group]?.permissions ?? [])],
      projects,
    },
  ],
});

/**
 * Whether a guard lets a caller through.
 *
 * @param {ReturnType<typeof requireAction>} guard - The preHandler
 * @param {Auth} auth - The caller
 * @returns {Promise<boolean>} False when it refused
 */
const passes = async (guard, auth) => {
  try {
    await /** @type {any} */ (guard)({ auth });

    return true;
  } catch (error) {
    assert.equal(/** @type {any} */ (error).code, 'E_FORBIDDEN');

    return false;
  }
};

describe('the guards of the built-in roles', () => {
  it('let in whoever holds any of the permissions somewhere', async () => {
    const guard = requireAction(['queue', 'operate']);

    for (const [group, expected] of /** @type {const} */ ([
      ['write', true],
      ['sre', true],
      ['triage', false],
    ])) {
      const passed = await passes(guard, member(group, ['p']));
      assert.equal(passed, expected, group);
    }
  });

  it('ask for every project where a thing has none', async () => {
    for (const [
      permission,
      group,
      projects,
      expected,
    ] of /** @type {const} */ ([
      ['operate', 'sre', null, true],
      ['operate', 'sre', ['p'], false],
      ['manage', 'owner', ['p'], false],
      ['manage', 'developer', null, false],
      ['approve', 'approver', null, true],
      // Its `approve` never reaches what can change the server.
      ['approve', 'developer', null, false],
    ])) {
      const passed = await passes(
        requireEverywhere(permission),
        member(group, projects && [...projects])
      );
      assert.equal(passed, expected, `${permission} ${group} ${projects}`);
    }

    const machine = /** @type {Auth} */ ({
      role: 'orchestrator',
      actor: 'token:o',
      via: 'token',
    });
    const listed = await passes(
      requireEverywhere('manage', 'orchestrator'),
      machine
    );
    const unlisted = await passes(requireEverywhere('manage'), machine);
    assert.deepEqual([listed, unlisted], [true, false]);
  });

  it('take any of several permissions of one project', () => {
    const auth = member('sre', ['p']);
    const project = { id: 'p', name: 'web' };

    assert.doesNotThrow(() => assertMayIn(auth, ['queue', 'operate'], project));
    assert.throws(() => assertMayIn(auth, ['queue', 'manage'], project), {
      code: 'E_FORBIDDEN',
      message: /may not change the queue in web/,
    });
    assert.throws(
      () => assertMayIn(auth, 'operate', { id: 'q', name: 'api' }),
      { code: 'E_FORBIDDEN' }
    );
  });
});
