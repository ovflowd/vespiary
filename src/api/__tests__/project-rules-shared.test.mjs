/** @import { Lab } from './project-rules-lab.mjs' */

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { DRIVERS } from '#test/stores.mjs';

import {
  setRules,
  setSwitch,
  signIn,
  SOURCE,
  start,
} from './project-rules-lab.mjs';

for (const driver of DRIVERS) {
  describe(`The rule of projects on one repository (${driver})`, () => {
    /** @type {AsyncDisposableStack} */
    const resources = new AsyncDisposableStack();
    /** @type {Lab} */
    let lab;

    before(async () => {
      lab = await start(driver, resources);
      await lab.d.services.projects.update(lab.other, { source: SOURCE });
    });

    after(() => resources.disposeAsync());

    it('lets only an owner make one ask for less than another', async () => {
      // Max manages `site` and not the project that pushes to the same branches.
      const max = await signIn(lab, lab.max);
      const loose = { countOwnApprovals: true };

      const rules = await setRules(lab, max, loose);
      const on = await setSwitch(lab, max, true);
      const stricter = await setRules(lab, max, { minApprovals: 2 });

      assert.equal(rules.status, 403, JSON.stringify(rules.body));
      assert.match(rules.body.error.message, /Only an owner/);
      assert.equal(on.status, 403, JSON.stringify(on.body));
      assert.equal(stricter.status, 200, JSON.stringify(stricter.body));
    });
  });
}
