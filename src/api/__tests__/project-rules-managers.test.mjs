import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { projectLoosening } from '#api/routes/landing-confirm.mjs';
import { DRIVERS } from '#test/stores.mjs';

import {
  DEFAULTS,
  send,
  setRules,
  setSwitch,
  signIn,
  age,
  SOURCE,
  start,
  stored,
} from './project-rules-lab.mjs';

/** @import { Lab } from './project-rules-lab.mjs' */

for (const driver of DRIVERS) {
  describe(`A project admin and the landing approval rule (${driver})`, () => {
    /** @type {AsyncDisposableStack} */
    const resources = new AsyncDisposableStack();
    /** @type {Lab} */
    let lab;

    before(async () => {
      lab = await start(driver, resources);
    });

    after(() => resources.disposeAsync());

    it('changes every setting of the project, stricter and looser', async () => {
      const max = await signIn(lab, lab.max);
      const steps = [
        { minApprovals: 3, countOwnApprovals: false },
        { minApprovals: 2, countOwnApprovals: true },
        { minApprovals: 1 },
        undefined,
      ];
      for (const rules of steps) {
        const answer = await setRules(lab, max, rules);
        assert.equal(answer.status, 200, JSON.stringify(answer.body));
        const held = await stored(lab);
        assert.deepEqual(held.rules, rules);
      }
      for (const on of [true, false, null]) {
        const answer = await setSwitch(lab, max, on);
        assert.equal(answer.status, 200, JSON.stringify(answer.body));
        assert.equal(answer.body.orchestratorApproval.own, on);
      }
    });

    it('asks a session that confirmed too long ago for the passkey', async () => {
      const stale = await signIn(lab, lab.max);
      await age(lab);

      const rules = await setRules(lab, stale, { countOwnApprovals: true });
      const on = await setSwitch(lab, stale, true);

      for (const { status, body } of [rules, on]) {
        assert.equal(body.error?.code, 'E_CONFIRM', String(status));
        assert.equal(body.error.details.line, 'landing');
      }
    });

    it('gives the admin of one project nothing elsewhere', async () => {
      const max = await signIn(lab, lab.max);
      const nina = await signIn(lab, lab.nina);
      const loose = { countOwnApprovals: true };
      const url = '/api/v1/settings/landing';

      const rules = await setRules(lab, max, loose, lab.other);
      const on = await setSwitch(lab, max, true, lab.other);
      const theirs = await send(lab, max, { url, body: loose });
      const everywhere = await send(lab, nina, { url, body: loose });

      for (const { status, body } of [rules, on, theirs, everywhere]) {
        assert.equal(status, 403, JSON.stringify(body));
      }
      const defaults = await lab.d.services.settings.get('landing');
      assert.deepEqual(defaults, DEFAULTS);
    });

    it('takes the right to manage, not to approve or to read', async () => {
      for (const person of [lab.dev, lab.vic]) {
        const headers = await signIn(lab, person);
        const rules = await setRules(lab, headers, { minApprovals: 2 });
        const on = await setSwitch(lab, headers, true);

        assert.equal(rules.status, 403, JSON.stringify(rules.body));
        assert.equal(on.status, 403, JSON.stringify(on.body));
      }
    });

    it('adds no project with a looser rule of its own for them', async () => {
      const nina = await signIn(lab, lab.nina);
      const project = {
        name: 'fresh',
        sourceKind: 'git',
        source: 'https://git.example.test/a/fresh.git',
      };
      const rules = { countOwnApprovals: true };
      const own = { ...project, providerOverrides: { rules } };
      const url = '/api/v1/projects';

      const added = await send(lab, nina, { method: 'POST', url, body: own });
      const imported = await send(lab, nina, {
        method: 'POST',
        url: `${url}/import`,
        body: { name: 'fresh', account: 'any', repo: 'a/fresh' },
      });

      assert.equal(added.status, 403, JSON.stringify(added.body));
      assert.equal(imported.status, 403, JSON.stringify(imported.body));
      const found = await lab.d.services.projects.find('fresh');
      assert.equal(found, null);
    });

    it('refuses every token, also one of the admin', async () => {
      const { tokens } = lab.d.services;
      const own = await tokens.createFor({
        personId: lab.max,
        label: 'max',
        permissions: ['manage'],
      });
      const made = [own.token];
      const roles = /** @type {const} */ ([
        'admin',
        'operator',
        'orchestrator',
        'agent',
        'observer',
        'node',
        'runner',
      ]);
      for (const role of roles) {
        const { token } = await tokens.create({ label: role, role });
        made.push(token);
      }
      for (const token of made) {
        const headers = { authorization: `Bearer ${token}` };
        const rules = await setRules(lab, headers, { minApprovals: 1 });
        const on = await setSwitch(lab, headers, true);
        for (const { status, body } of [rules, on]) {
          assert.ok([401, 403].includes(status), JSON.stringify(body));
        }
      }
      // Turning it off only tightens, as before.
      const off = await setSwitch(
        lab,
        { authorization: `Bearer ${own.token}` },
        false
      );
      assert.equal(off.status, 200, JSON.stringify(off.body));
    });

    it('refuses the CLI on the server', async () => {
      const asked = projectLoosening(
        lab.d.daemon.ctx,
        /** @type {any} */ ({ via: 'socket', role: 'admin' })
      );
      const rules = { ...DEFAULTS, countOwnApprovals: true };

      await assert.rejects(
        asked({
          before: DEFAULTS,
          after: rules,
          project: { id: lab.site, name: 'site' },
          ownRule: true,
          sentence: 'Set it',
        }),
        { code: 'E_FORBIDDEN' }
      );
    });

    it('leaves moving to owners, deleting to the project’s own', async () => {
      const max = await signIn(lab, lab.max);
      const nina = await signIn(lab, lab.nina);
      const kept = await setRules(lab, max, { minApprovals: 2 });
      assert.equal(kept.status, 200, JSON.stringify(kept.body));
      const url = `/api/v1/projects/${lab.site}`;
      const source = 'https://git.example.test/a/moved.git';
      const loose = { rules: { minApprovals: 1 } };

      const moved = await send(lab, nina, { url, body: { source } });
      const both = await send(lab, nina, {
        url,
        body: { source, providerOverrides: loose },
      });
      const gone = await send(lab, max, { method: 'DELETE', url });

      for (const { status, body } of [moved, both, gone]) {
        assert.equal(status, 403, JSON.stringify(body));
      }
      const held = await stored(lab);
      assert.deepEqual(held, { rules: { minApprovals: 2 }, source: SOURCE });

      const pia = await signIn(lab, lab.pia);
      const deleted = await send(lab, pia, { method: 'DELETE', url });
      assert.equal(deleted.status, 204, JSON.stringify(deleted.body));
    });
  });
}
