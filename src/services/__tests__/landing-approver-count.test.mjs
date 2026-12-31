import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { addOwner, addPasskey, createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

/** @typedef {Awaited<ReturnType<typeof createTestServices>>} TestServices */

const confirmLoosening = async () => {};

/** @param {TestServices} t - Services
 * @param {string} name - A git project
 * @returns {Promise<string>} Its id */
const project = async ({ services }, name) => {
  const { id } = await services.projects.create({
    name,
    sourceKind: 'git',
    source: `https://git.example.test/a/${name}.git`,
  });

  return id;
};

/** @param {TestServices} t - Services
 * @param {string} name - Who
 * @param {string} group - Their group
 * @param {string[] | null} projects - Where, null for every project */
const join = async ({ services }, name, group, projects) => {
  const { id } = await services.people.create({
    name,
    groups: [{ group, projects }],
  });
  await addPasskey(services, id);
};

/** One owner; an admin, a developer and someone who may not approve in `site`.
 * @param {TestServices} t - Services
 * @returns {Promise<{ site: string, other: string }>} The projects */
const staff = async t => {
  const site = await project(t, 'site');
  const other = await project(t, 'other');
  await addOwner(t, 'ada');
  await addPasskey(t.services, 'ada');
  await join(t, 'Max', 'admin', [site]);
  await join(t, 'Dev', 'developer', [site]);
  await join(t, 'Walt', 'write', [site]);
  await t.services.people.create({
    name: 'Nokey',
    groups: [{ group: 'developer', projects: null }],
  });

  return { site, other };
};

/** @param {TestServices} t - Services
 * @param {string} id - Project
 * @param {number} minApprovals - Its own number
 * @returns {Promise<unknown>} Once stored */
const ask = ({ services }, id, minApprovals) =>
  services.projects.update(
    id,
    { providerOverrides: { rules: { minApprovals } } },
    { confirmLoosening }
  );

/** @param {TestServices} t - Services
 * @param {number} minApprovals - The number for all projects
 * @returns {Promise<unknown>} Once stored */
const askAll = ({ services }, minApprovals) =>
  services.settings.update('landing', { minApprovals }, { confirmLoosening });

/** @param {number} count - Who can approve
 * @param {string} where - Where
 * @returns {{ code: string, message: RegExp }} The refusal */
const only = (count, where) => ({
  code: 'E_INVALID',
  message: new RegExp(
    `^Only ${count} ${count === 1 ? 'person' : 'people'} can approve landings of ${where},`
  ),
});

for (const driver of DRIVERS) {
  describe(`How many approvals can be asked for (${driver})`, () => {
    it('counts everyone with a passkey who may approve in the project', async () => {
      await using t = await createTestServices({ driver });
      const { site, other } = await staff(t);

      await ask(t, site, 3);
      await assert.rejects(ask(t, site, 4), only(3, 'the project site'));
      await assert.rejects(ask(t, other, 2), only(1, 'the project other'));
    });

    it('asks of the number for all what each project that follows it has', async () => {
      await using t = await createTestServices({ driver });
      const { site, other } = await staff(t);
      await assert.rejects(askAll(t, 2), only(1, 'the project other'));

      await join(t, 'Olaf', 'developer', [other]);
      await askAll(t, 2);
      await assert.rejects(askAll(t, 3), only(2, 'the project other'));

      await ask(t, other, 1);
      await askAll(t, 3);
      const rules = await t.services.settings.get('landing');
      assert.equal(rules.minApprovals, 3);
      const held = await t.services.projects.get(site);
      assert.deepEqual(held.providerOverrides, {});
    });

    it('counts who may approve everywhere while no project follows', async () => {
      await using t = await createTestServices({ driver });
      await addOwner(t, 'ada');
      await addPasskey(t.services, 'ada');
      await assert.rejects(askAll(t, 2), only(1, 'every project'));

      await join(t, 'Eve', 'developer', null);
      await askAll(t, 2);
    });
  });
}
