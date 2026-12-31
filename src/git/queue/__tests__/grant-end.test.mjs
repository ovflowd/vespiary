import assert from 'node:assert/strict';
import { it } from 'node:test';

import { addPasskey, createTestServices } from '#test/services.mjs';

import { control } from '../control.mjs';
import { lanes } from '../merge.mjs';
import { processProject } from '../processor.mjs';
import { readLane } from '../state.mjs';
import { lab, submitAll } from './queue-lab.mjs';

/** @import {Lab} from './queue-lab.mjs' */
/** @import {TestServices} from '#test/types.d.ts' */

const owner = 'person:operator';
const policy = { checks: [['npm', 'test']], approvalMode: 'standing' };

/** @param {Lab} repo - Fixture
 * @param {object} changes - Queue settings to change */
async function configure({ p, t }, changes) {
  const { land } = /** @type {{land:object}} */ (p.providerOverrides);
  const project = await t.services.projects.update(p.id, {
    providerOverrides: {
      ...p.providerOverrides,
      land: { ...land, ...changes },
    },
  });
  Object.assign(p, project);
}

/** @param {Lab} repo - Fixture
 * @param {string} passkey - What confirms it */
async function grant({ ctx, p }, passkey) {
  const [{ scope } = { scope: '' }] = await lanes(ctx);
  const input = /** @type {const} */ ({ action: 'grant', id: p.id, scope });
  await control(ctx, { ...input, passkey }, owner, true);
}

/** @param {Lab} repo - Fixture
 * @returns {Promise<any>} The queue as the dashboard gets it */
async function shown({ ctx }) {
  const [lane] = await lanes(ctx);
  return lane;
}

/** @param {TestServices} t - Scratch services
 * @param {object} [extra] - Queue settings
 * @returns {Promise<{repo:Lab,passkey:string}>} A queue with a grant */
async function granted(t, extra = {}) {
  const repo = await lab(t, { ...policy, ...extra });
  const passkey = await addPasskey(t.services, 'operator');
  await grant(repo, passkey);
  return { repo, passkey };
}

for (const approvalMode of ['standing', 'automatic']) {
  it(`names the changed checks that ended ${approvalMode} approval`, async () => {
    await using t = await createTestServices();
    const { repo, passkey } = await granted(t, {
      approvalMode,
      requiredChecks: [],
    });
    const before = await shown(repo);
    assert.equal(before.grantEnded, undefined);
    await configure(repo, { checks: [['npm', 'run', 'gate']] });
    const ended = await shown(repo);
    assert.equal(ended.grant, undefined);
    assert.deepEqual(ended.grantEnded, {
      why: 'settings',
      changed: ['merge checks'],
    });

    // A pass saves the queue without the grant, and keeps why.
    await submitAll(repo, ['one']);
    await processProject(repo.ctx, repo.p);
    const stored = await readLane(repo.ctx, repo.p);
    assert.equal(stored.grantEnded?.why, 'settings');
    const later = await shown(repo);
    assert.deepEqual(later.grantEnded?.changed, ['merge checks']);

    await grant(repo, passkey);
    const again = await shown(repo);
    assert.ok(again.grant);
    assert.equal(again.grantEnded, undefined);
  });
}

it('says who revoked a grant', async () => {
  await using t = await createTestServices();
  const { repo } = await granted(t);
  const revoke = () =>
    control(repo.ctx, { action: 'revoke', id: repo.p.id }, owner, true);
  await revoke();
  // Revoking what is already off keeps what was recorded.
  await revoke();
  const lane = await shown(repo);
  assert.deepEqual(lane.grantEnded, { why: 'revoked', by: owner });
});

it('says when a standing approval expired', async () => {
  await using t = await createTestServices();
  const { repo } = await granted(t);
  const { grant: given } = await readLane(repo.ctx, repo.p);
  const until = Number(given?.until);
  t.clock.set(until);
  const lane = await shown(repo);
  assert.deepEqual(lane.grantEnded, { why: 'expired', at: until, by: owner });
});

it('says that the giver can no longer give it', async () => {
  await using t = await createTestServices();
  const { repo, passkey } = await granted(t);
  await t.services.webSessions.removeCredential(passkey);
  const lane = await shown(repo);
  assert.equal(lane.grant, undefined);
  assert.deepEqual(lane.grantEnded, { why: 'lost', by: owner });
});

it('does not name a change made after the grant ended', async () => {
  await using t = await createTestServices();
  const { repo } = await granted(t);
  await configure(repo, { checks: [['npm', 'run', 'gate']] });
  await processProject(repo.ctx, repo.p);
  await configure(repo, { mergeMethod: 'rebase' });
  const lane = await shown(repo);
  assert.deepEqual(lane.grantEnded, {
    why: 'settings',
    changed: ['merge checks'],
  });
});

/** @type {Record<string,(repo:Lab,passkey:string)=>Promise<unknown>>} */
const afterExpiry = {
  'a settings change': repo =>
    configure(repo, { checks: [['npm', 'run', 'gate']] }),
  'a removed passkey': ({ ctx }, passkey) =>
    ctx.services.webSessions.removeCredential(passkey),
};

for (const [event, happen] of Object.entries(afterExpiry)) {
  it(`still says expired after ${event}`, async () => {
    await using t = await createTestServices();
    const { repo, passkey } = await granted(t);
    const { grant: given } = await readLane(repo.ctx, repo.p);
    const until = Number(given?.until);
    t.clock.set(until);
    await happen(repo, passkey);
    const expired = { why: 'expired', at: until, by: owner };
    const lane = await shown(repo);
    assert.deepEqual(lane.grantEnded, expired);

    await submitAll(repo, ['one']);
    await processProject(repo.ctx, repo.p);
    const later = await shown(repo);
    assert.deepEqual(later.grantEnded, expired);
  });
}
