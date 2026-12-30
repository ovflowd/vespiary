import assert from 'node:assert/strict';
import { it } from 'node:test';

import { MINUTE_MS } from '#core/constants.mjs';
import { createTestServices } from '#test/services.mjs';

import { requiredContexts } from '../../required-ci.mjs';
import { control } from '../control.mjs';
import { processProject } from '../processor.mjs';
import { entriesOf, shown } from './queue-lab.mjs';
import { replies, drive, rebuild } from './recall-lab.mjs';

/** @import { Lab } from './queue-lab.mjs' */
/** @import { Entry } from '../types.d.ts' */

/** Let the host report checks, which the real reader judges.
 * @param {Lab} repo - Queue
 * @param {(sha:string,name:string)=>string|null|undefined} conclude - Result on a commit, undefined while nothing is reported
 * @param {{names?:string[],required?:string[]}} [checks] - What the host runs, and which of it the branch requires */
function hostCheck(
  { ctx },
  conclude,
  { names = ['test'], required = names } = {}
) {
  ctx.requiredChecks = async (_, __, base) => (sha, named, selected, options) =>
    requiredContexts(
      async path => {
        if (path.startsWith('branches/')) {
          return {
            checks: required.map(context => ({ context, app_id: null })),
          };
        }
        if (path.startsWith('rules/')) {
          return [];
        }
        const runs = names.map(name => ({
          name,
          app: { id: 1 },
          conclusion: conclude(path.split('/')[1], name),
        }));
        const check_runs = path.includes('/check-runs')
          ? runs.filter(run => run.conclusion !== undefined)
          : [];
        return { check_runs, statuses: [] };
      },
      base,
      sha,
      { named: named === true, selected, ...options }
    );
}

/** Pass until nothing changes any more.
 * @param {Lab} repo - Queue
 * @param {string} id - Entry
 * @returns {Promise<Entry>} Where it ended */
async function settled(repo, id) {
  let e;
  for (let i = 0; i < 16; i++) {
    await processProject(repo.ctx, repo.p);
    const entries = await entriesOf(repo);
    e = entries.get(id);
    assert.ok(e);
    await repo.serve(replies(e));
  }
  return /** @type {Entry} */ (e);
}

/** @param {Entry} e - Queue entry
 * @returns {number} How often it was rebuilt without saved answers */
const plainRebuilds = ({ history }) =>
  history?.filter(line => line.startsWith('Rebuilding without')).length ?? 0;

for (const [what, mode, policy] of /** @type {const} */ ([
  ['every entry waits for', 'approved', { waitForRequiredCI: true }],
  ['the project selects', 'approved', { requiredChecks: ['test'] }],
  ['a standing approval needs', 'standing', {}],
])) {
  it(`falls back once when a host check fails that ${what}`, async () => {
    await using t = await createTestServices();
    const { repo, old } = await rebuild(t, mode, {
      policy: { ...policy, parkStoppedConflicts: true },
    });
    const base = await repo.run('rev-parse', 'main');
    hostCheck(repo, sha => (sha === base ? 'success' : 'failure'));
    const e = await drive(repo, old.id, 'waiting');
    assert.equal(e.plain, e.head);
    assert.equal(e.accepted, undefined);
    assert.equal(e.approvals, undefined);
    assert.equal(e.reason, undefined);
    assert.match(String(e.history?.at(-1)), /Required CI failed: test/);
    await drive(repo, old.id, 'writer');
    const last = await settled(repo, old.id);
    assert.equal(last.repair?.cheap, undefined);
    assert.ok(last.repair?.attempts.length);
    assert.equal(plainRebuilds(last), 1);
    const audit = await t.services.audit.list({ action: 'merge.recall' });
    assert.equal(audit.length, 2);
    const tip = await repo.run('rev-parse', 'main');
    assert.equal(tip, base);
  });
}

for (const [what, target, candidate] of /** @type {const} */ ([
  ['is still running', 'success', null],
  ['fails on the target too', 'failure', 'failure'],
])) {
  it(`keeps recalled work while a selected check ${what}`, async () => {
    await using t = await createTestServices();
    const { repo, old } = await rebuild(t, 'approved', {
      policy: { requiredChecks: ['test'] },
    });
    const base = await repo.run('rev-parse', 'main');
    hostCheck(repo, sha => (sha === base ? target : candidate));
    const e = await settled(repo, old.id);
    assert.equal(e.state, 'needs decision');
    assert.equal(e.repair?.cheap, 'recall');
    assert.equal(plainRebuilds(e), 0);
  });
}

it('falls back when a required host check fails right before the push', async () => {
  await using t = await createTestServices();
  const { repo, old } = await rebuild(t, 'approved', {
    policy: { waitForRequiredCI: true },
  });
  const {
    id,
    base: expected,
    candidate,
  } = await drive(repo, old.id, 'needs decision');
  await control(
    repo.ctx,
    { action: 'approve', id, expected, candidate },
    'person:operator',
    true
  );
  await drive(repo, id, 'landing');
  hostCheck(repo, sha => (sha === expected ? 'success' : 'failure'));
  await processProject(repo.ctx, repo.p);
  const entries = await entriesOf(repo);
  const e = entries.get(id);
  assert.equal(e?.state, 'waiting', e?.reason);
  assert.equal(e.plain, e.head);
  assert.equal(e.approvals, undefined);
  assert.equal(e.inFlight, undefined);
  assert.equal(e.actor, undefined);
  const tip = await repo.run('rev-parse', 'main');
  assert.equal(tip, expected);
});

for (const [what, policy] of /** @type {const} */ ([
  ['the branch requires', { waitForRequiredCI: true }],
  ['the project selects', { requiredChecks: ['commitlint'] }],
])) {
  it(`stops for a person when only a message check fails that ${what}`, async () => {
    await using t = await createTestServices();
    const { repo, old } = await rebuild(t, 'approved', {
      policy: { ...policy, parkStoppedConflicts: true },
    });
    const base = await repo.run('rev-parse', 'main');
    hostCheck(
      repo,
      (sha, name) => (sha === base || name === 'test' ? 'success' : 'failure'),
      { names: ['commitlint', 'test'] }
    );
    const e = await settled(repo, old.id);
    assert.equal(plainRebuilds(e), 0);
    assert.equal(e.state, 'failed');
    assert.match(String(e.reason), /Commit message checks still fail/);
  });
}

it('falls back once when a message check fails with another one', async () => {
  await using t = await createTestServices();
  const { repo, old } = await rebuild(t, 'approved', {
    policy: { waitForRequiredCI: true },
  });
  const base = await repo.run('rev-parse', 'main');
  hostCheck(repo, sha => (sha === base ? 'success' : 'failure'), {
    names: ['commitlint', 'test'],
  });
  const e = await drive(repo, old.id, 'waiting');
  assert.equal(e.plain, e.head);
});

it('falls back on a selected check where the branch requires none', async () => {
  await using t = await createTestServices();
  const { repo, old } = await rebuild(t, 'approved', {
    policy: { waitForRequiredCI: true, requiredChecks: ['test'] },
  });
  const base = await repo.run('rev-parse', 'main');
  hostCheck(repo, sha => (sha === base ? 'success' : 'failure'), {
    required: [],
  });
  const e = await drive(repo, old.id, 'waiting');
  assert.equal(e.plain, e.head);
});

it('starts over without the wait for a check that reported late', async () => {
  await using t = await createTestServices();
  const { repo, old } = await rebuild(t, 'approved', {
    policy: { waitForRequiredCI: true },
  });
  const base = await repo.run('rev-parse', 'main');
  /** @type {Map<string,string>} */
  const late = new Map();
  hostCheck(repo, sha => (sha === base ? 'success' : late.get(sha)));
  const { candidate } = await drive(repo, old.id, 'checking');
  assert.ok(candidate);
  await settled(repo, old.id);
  t.clock.advance(6 * MINUTE_MS);
  await processProject(repo.ctx, repo.p);
  const before = await entriesOf(repo);
  assert.ok(before.get(old.id)?.checksWait?.missingAt);
  late.set(candidate, 'failure');
  t.clock.advance(2 * MINUTE_MS);
  const e = await drive(repo, old.id, 'waiting');
  assert.equal(e.plain, e.head);
  assert.equal(e.checksWait, undefined);
  const view = await shown(repo, e.id);
  assert.doesNotMatch(view.status, /Blocked/);
});
