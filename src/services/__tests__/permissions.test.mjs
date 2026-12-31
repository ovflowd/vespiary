import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  describePermissions,
  describeRights,
  effectivePermissions,
  listensTo,
  may,
} from '../permissions.mjs';

/** @import { PersonPermissions } from '../types.d.ts' */

/**
 * A person with roles and permissions of their own.
 *
 * @param {string[]} roles - Roles
 * @param {PersonPermissions} permissions - Own permissions
 * @returns {{ roles: string[], permissions: PersonPermissions }} The person
 */
const own = (roles, permissions) => ({ roles, permissions });

const web = { id: 'p_web', name: 'web' };
const api = { id: 'p_api', name: 'api' };

describe('person permissions', () => {
  it('gives each role its actions everywhere when a person has none of their own', () => {
    assert.deepEqual(effectivePermissions({ roles: ['observer'] }).actions, [
      'ask',
    ]);
    assert.deepEqual(effectivePermissions({ roles: ['member'] }).actions, [
      'ask',
      'request',
    ]);
    const approver = effectivePermissions({ roles: ['approver', 'member'] });
    assert.deepEqual(approver.actions, ['ask', 'request', 'approve', 'queue']);
    assert.equal(approver.projects, null);
    assert.deepEqual(approver.chats, ['dm', 'group']);
    assert.equal(approver.custom, false);
  });

  it('replaces what the roles give with a person’s own permissions', () => {
    const person = own(['approver'], {
      actions: ['ask', 'approve'],
      projects: ['web'],
      chats: ['group'],
      channels: null,
    });
    const granted = effectivePermissions(person);
    assert.equal(granted.custom, true);
    assert.deepEqual(granted.actions, ['ask', 'approve']);
    assert.equal(may(person, 'request'), false);
    assert.equal(may(person, 'approve', { project: web }), true);
    assert.equal(may(person, 'approve', { project: api }), false);
    assert.equal(may(person, 'approve', { project: null }), false);
    assert.equal(may(person, 'ask', { chatKind: 'dm' }), false);
    assert.equal(listensTo(person, { chatKind: 'dm', channelId: 'tg' }), false);
    assert.equal(
      listensTo(person, { chatKind: 'group', channelId: 'tg' }),
      true
    );
  });

  it('never narrows an owner, so nobody locks themselves out', () => {
    const owner = own(['owner'], {
      actions: [],
      projects: [],
      chats: ['dm'],
      channels: [],
    });
    assert.equal(may(owner, 'approve', { project: null }), true);
    assert.equal(
      listensTo(owner, { chatKind: 'group', channelId: 'slack' }),
      true
    );
    assert.equal(effectivePermissions(owner).custom, false);
  });

  it('matches projects by id or name and channels by id', () => {
    const person = own(['member'], {
      actions: ['request'],
      projects: ['p_api'],
      chats: ['dm', 'group'],
      channels: ['wa'],
    });
    assert.equal(may(person, 'request', { project: api }), true);
    assert.equal(may(person, 'request', { channelId: 'wa' }), true);
    assert.equal(may(person, 'request', { channelId: 'tg' }), false);
  });

  it('describes permissions in one line', () => {
    assert.equal(
      describePermissions(effectivePermissions({ roles: ['member'] })),
      'ask, request; every project; DMs and groups'
    );
    assert.equal(
      describePermissions({
        actions: [],
        projects: ['web'],
        chats: ['group'],
        channels: ['wa'],
      }),
      'nothing; projects web; groups only; channels wa'
    );
    assert.equal(
      describePermissions({
        actions: ['ask'],
        projects: [],
        chats: ['dm'],
        channels: null,
      }),
      'ask; projects none; DMs only'
    );
  });

  it('names what only a built-in group gives', () => {
    const sre = {
      group: 'sre',
      name: 'SRE',
      permissions: ['ask', 'operate'],
      projects: null,
    };
    assert.equal(
      describeRights({
        roles: ['observer'],
        permissions: null,
        groups: [/** @type {any} */ (sre)],
      }),
      'ask, operate; every project; DMs and groups'
    );
  });
});
