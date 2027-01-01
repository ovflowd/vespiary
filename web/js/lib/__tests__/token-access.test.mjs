import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  BOX_IDS,
  closeOver,
  defaultBoxes,
  ROWS as CATALOGUE,
  unmetNeeds,
} from '#access/catalogue.mjs';

import {
  accessText,
  heldOn,
  offeredBoxes,
  passkeyText,
  sameAccess,
  switchOff,
  switchOn,
} from '../token-access.mjs';

/** @import { SwitchRow } from '../token-types.d.ts' */

/** As the dashboard gets them. */
const ROWS = /** @type {SwitchRow[]} */ (structuredClone(CATALOGUE));

/** Every box beside the reads of a new token, and every pair of boxes. */
const STARTS = [
  defaultBoxes(),
  ...BOX_IDS.map(id => switchOn(ROWS, defaultBoxes(), id)),
  ...BOX_IDS.flatMap(a =>
    BOX_IDS.map(b => switchOn(ROWS, switchOn(ROWS, [], a), b))
  ),
];

describe('the switches of the dialog', () => {
  it('turns on what the server would add, and what a box needs', () => {
    for (const value of STARTS) {
      assert.deepEqual(value, closeOver(value));
      assert.deepEqual(unmetNeeds(value), []);
    }

    assert.deepEqual(switchOn(ROWS, [], 'landings:write'), [
      'jobs:read',
      'jobs:write',
      'approvals:read',
      'approvals:write',
      'landings:write',
      'merge:read',
    ]);
  });

  it('turns off what needs the box, and never a box the server holds on', () => {
    for (const value of STARTS) {
      const locked = heldOn(ROWS, value);

      for (const box of value.filter(id => !locked.has(id))) {
        const left = switchOff(ROWS, value, box);
        assert.equal(left.includes(box), false, box);
        assert.deepEqual(left, closeOver(left), box);
        assert.deepEqual(unmetNeeds(left), [], box);
      }
    }
  });

  it('offers no box whose needs its person does not hold', () => {
    const held = ['approvals:write', 'landings:write', 'jobs:read'];
    assert.deepEqual(offeredBoxes(ROWS, held), [
      'jobs:read',
      'approvals:write',
    ]);
  });

  it('takes the owner switch to stand alone', () => {
    assert.equal(sameAccess(['owner', 'jobs:read'], ['owner']), true);
    assert.equal(sameAccess(['jobs:read'], ['jobs:read', 'queue:read']), false);
    assert.equal(sameAccess(['queue:read', 'jobs:read'], ['jobs:read']), false);
  });

  it('says what saving asks for', () => {
    const before = ['jobs:read'];
    const quiet =
      'Adding anything asks for your passkey. Taking away does not.';
    assert.equal(passkeyText(ROWS, before, []), quiet);
    assert.equal(
      passkeyText(ROWS, before, ['jobs:read', 'jobs:write', 'audit:read']),
      'You are adding Read for Audit log, and Write for Jobs: saving asks for your passkey.'
    );
    assert.equal(
      passkeyText(ROWS, before, ['owner', 'jobs:read']),
      'You are adding everything an owner can do: saving asks for your passkey.'
    );
    assert.equal(
      passkeyText(ROWS, ['owner'], ['jobs:write']),
      'Taking away asks for no passkey.'
    );
  });

  it('names a narrowed token in the list', () => {
    const all = defaultBoxes();
    const without = (/** @type {string[]} */ ...ids) =>
      all.filter(id => !ids.includes(id));

    assert.equal(accessText(ROWS, all), 'Reads all');
    assert.equal(
      accessText(ROWS, closeOver([...all, 'queue:write', 'approvals:write'])),
      'Reads all · writes Queue, Approvals'
    );
    assert.equal(
      accessText(ROWS, closeOver([...all, 'audit:read', 'jobs:write'])),
      'Reads all, and Audit log · writes Jobs'
    );
    assert.equal(
      accessText(ROWS, without('memory:read')),
      'Reads all but Memory'
    );
    assert.equal(
      accessText(ROWS, ['machines:read', 'activity:read']),
      'Reads Activity, Machines'
    );
    assert.equal(
      accessText(ROWS, ['cleanup:write']),
      'Writes Clean-up and replies'
    );
    assert.equal(accessText(ROWS, []), 'Nothing');
  });
});
