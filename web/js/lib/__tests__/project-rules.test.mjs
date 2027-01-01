import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { resolveQueue } from '#config/sections/merge-queue.mjs';
import { SECTION_SCHEMAS } from '#config/settings.mjs';
import { effectivePolicy } from '#git/policy.mjs';
import { acceptsEnrollment } from '#git/queue/policy.mjs';
import { resolveRules } from '#services/landing-rules.mjs';
import { policyFor } from '#services/review/policy.mjs';

import { inForce, projectRules } from '../project-rules.mjs';
import { waitingNow } from '../project-waiting.mjs';

/**
 * @param {'landing' | 'mergeQueue' | 'swarm' | 'gitPolicy'} name - A settings section
 * @returns {any} Its defaults
 */
const defaults = name => SECTION_SCHEMAS[name].parse(undefined);

/**
 * The facts of a Git project with the merge queue on, changed where a test
 * says so.
 *
 * @param {Record<string, any>} [overrides] - Its `providerOverrides`
 * @param {Record<string, any>} [other] - Other facts to change
 * @param {Record<string, any>} [project] - Fields of the project to change
 * @returns {any} The facts
 */
const facts = (overrides = {}, other = {}, project = {}) => ({
  project: {
    id: 'p_1',
    name: 'demo',
    sourceKind: 'git',
    pushBranches: true,
    orchestratorApproval: { own: null, allowed: false },
    providerOverrides: { mergeQueue: { enabled: true }, ...overrides },
    ...project,
  },
  landing: defaults('landing'),
  mergeQueue: defaults('mergeQueue'),
  swarm: defaults('swarm'),
  messaging: { channels: [] },
  gitPolicy: defaults('gitPolicy'),
  lanes: [],
  clusterPushes: false,
  ...other,
});

/**
 * @param {any} given - The facts
 * @param {string} title - A section
 * @returns {string} Its sentences, or nothing
 */
const said = (given, title) =>
  projectRules(given)
    .find(section => section.title === title)
    ?.lines.join('\n') ?? '';

describe("a project's rules in words", () => {
  it('reads the settings in force as the server does', async () => {
    const overrides = {
      rules: { minApprovals: 3 },
      land: { approvalHours: 4 },
      mergeQueue: { enabled: true, approvalMode: 'standing' },
      review: { maxRounds: 2, autoExtend: false },
    };
    const given = facts(overrides);
    const force = inForce(given);

    assert.deepEqual(force.rules, resolveRules(given.landing, overrides));
    const queue = resolveQueue(given.mergeQueue, overrides);
    for (const key of ['enabled', 'approvalMode', 'approvalHours']) {
      assert.equal(force.queue[key], Reflect.get(queue, key), key);
    }
    assert.equal(force.queue.queueReviewedWork, queue.queueReviewedWork);
    const review = await policyFor(
      /** @type {any} */ ({ get: async () => given.swarm }),
      given.project
    );
    assert.deepEqual(force.review, review);
  });

  it('says who approves a landing', () => {
    assert.match(
      said(facts(), 'Landing'),
      /^A person approves each landing\./m
    );
    const two = facts({
      mergeQueue: { enabled: true },
      rules: { minApprovals: 2, countOwnApprovals: true },
    });
    assert.match(said(two, 'Landing'), /^2 different people approve/m);
    assert.match(said(two, 'Landing'), /had a part in the work counts/);
    assert.equal(said(two, 'Always left to a person'), '');
  });

  it('names the orchestrator only where one approval is enough', () => {
    const allowed = { orchestratorApproval: { own: true, allowed: true } };
    const on = facts({}, {}, allowed);

    assert.match(said(on, 'Landing'), /orchestrator may approve a landing/);
    assert.match(said(on, 'Always left to a person'), /never approves/);
    const two = facts(
      { mergeQueue: { enabled: true }, rules: { minApprovals: 2 } },
      {},
      allowed
    );
    assert.match(said(two, 'Landing'), /orchestrator does not approve here/);
    assert.doesNotMatch(said(two, 'Landing'), /may approve a landing/);
  });

  it('says that approvals can be given in advance', () => {
    const standing = facts({
      mergeQueue: {
        enabled: true,
        approvalMode: 'standing',
        approvalHours: 8,
      },
    });
    assert.match(said(standing, 'Landing'), /in advance, for 8 hours/);
    assert.match(
      said(standing, 'Always left to a person'),
      /started by itself/
    );
    const automatic = facts({
      mergeQueue: { enabled: true, approvalMode: 'automatic' },
    });
    assert.match(said(automatic, 'Landing'), /land by itself/);
  });

  it('says that nothing lands where no queue does', () => {
    assert.match(said(facts({ mergeQueue: {} }), 'Landing'), /queue is off/);
    assert.match(
      said(facts({}, {}, { sourceKind: 'path' }), 'Landing'),
      /does not land/
    );
    const files = facts({}, {}, { sourceKind: 'sftp', remoteId: 'r_1' });
    assert.match(said(files, 'Landing'), /writes it back/);
    assert.equal(said(files, 'Pushes'), '');
  });

  it('counts the review rounds it gives', () => {
    const lines = said(facts(), 'Reviews');
    assert.match(lines, /After 7 rounds it adds 3 at a time.*up to 12 in all/);
    const short = facts({
      mergeQueue: { enabled: true },
      review: { maxRounds: 2, autoExtend: false },
    });
    assert.match(said(short, 'Reviews'), /after 2 rounds at the latest/);
    const off = facts({ review: { enabled: false } });
    assert.match(said(off, 'Reviews'), /does not review/);
    const wait = facts({ review: { autoFix: false } });
    assert.match(said(wait, 'Reviews'), /Findings wait for a person/);
  });

  it('says whether reviewed work joins the queue as the queue decides', () => {
    /** @type {[Record<string, unknown>, boolean | undefined][]} */
    const cases = [
      [{ enabled: true }, undefined],
      [{ enabled: true, queueReviewedWork: false }, undefined],
      [{ enabled: true, queueReviewedWork: true }, false],
      [{ enabled: true }, false],
    ];
    for (const [mergeQueue, lane] of cases) {
      const lanes = [{ project: 'p_1', automatic: lane, entries: [] }];
      const given = facts({ mergeQueue }, { lanes });
      const joins = acceptsEnrollment(
        given.project,
        resolveQueue(given.mergeQueue, given.project.providerOverrides),
        lanes[0],
        true
      );
      assert.equal(
        /joins the merge queue by itself/.test(said(given, 'Reviews')),
        joins,
        JSON.stringify([mergeQueue, lane])
      );
    }
  });

  it('says where branches go and who hears', () => {
    assert.match(said(facts(), 'Pushes'), /are pushed/);
    assert.match(
      said(facts({}, {}, { pushBranches: false }), 'Pushes'),
      /not pushed/
    );
    assert.match(said(facts(), 'Who hears about it'), /No chat is connected/);
    const chat = { messaging: { channels: [{ enabled: true }] } };
    assert.match(
      said(facts({}, chat), 'Who hears about it'),
      /Chat is connected too/
    );
  });

  it('asks no later than the release policy does', () => {
    const fixed = facts({ review: { autoExtend: false } });
    assert.match(said(fixed, 'Reviews'), /after 5 rounds at the latest/);
    const strict = facts({
      review: { autoExtend: false, convergence: 'strict' },
    });
    assert.match(said(strict, 'Reviews'), /After 7 rounds it asks a person\./);
  });

  it('says where a second review can accept work by itself', () => {
    const accepts = /accepts it with follow-ups, without asking/;
    assert.doesNotMatch(said(facts(), 'Reviews'), accepts);
    const on = facts({ review: { autoShipWhenTriaged: true } });
    assert.match(said(on, 'Reviews'), accepts);
    const strict = facts({
      review: { autoShipWhenTriaged: true, convergence: 'strict' },
    });
    assert.doesNotMatch(said(strict, 'Reviews'), accepts);
  });

  it('keeps the approvals in advance beside the orchestrator', () => {
    const given = facts(
      { mergeQueue: { enabled: true, approvalMode: 'automatic' } },
      {},
      { orchestratorApproval: { own: true, allowed: true } }
    );
    assert.match(said(given, 'Landing'), /orchestrator may approve/);
    assert.match(said(given, 'Landing'), /land by itself/);
  });

  it('says that nothing lands while job branches stay here', () => {
    const given = facts({}, {}, { pushBranches: false });
    assert.match(said(given, 'Landing'), /needs job branches to be pushed/);
    assert.doesNotMatch(said(given, 'Reviews'), /merge queue/);
    assert.equal(said(given, 'Always left to a person'), '');
  });

  it('leaves out what a branch may have chosen where that is unseen', () => {
    const unseen = facts({}, { lanes: null });
    assert.doesNotMatch(said(unseen, 'Reviews'), /merge queue/);
  });

  it('says which pushed branches get a pull request', () => {
    const opens = /opens a pull request/;
    const gitPolicy = { ...defaults('gitPolicy'), delivery: 'pull-request' };
    assert.doesNotMatch(said(facts(), 'Pushes'), /pull request/);
    assert.match(said(facts({}, { gitPolicy }), 'Pushes'), opens);
    const own = { gitPolicy: { delivery: 'branch' } };
    assert.equal(effectivePolicy(gitPolicy, own).delivery, 'branch');
    assert.doesNotMatch(said(facts(own, { gitPolicy }), 'Pushes'), opens);
    const off = facts({}, { gitPolicy }, { pushBranches: false });
    assert.doesNotMatch(said(off, 'Pushes'), opens);
  });

  it('speaks of CI repair only where the host runs checks', () => {
    assert.equal(said(facts(), 'Checks after landing'), '');
    const off = facts({}, {}, { ci: {} });
    assert.match(said(off, 'Checks after landing'), /does not repair/);
    const on = facts(
      { ciRepair: { enabled: true } },
      {},
      { ci: { repairsWait: 'CI repairs wait' } }
    );
    assert.match(said(on, 'Checks after landing'), /repairs broken code/);
    assert.match(said(on, 'Checks after landing'), /CI repairs wait\./);
  });

  it("lists what waits in the project's queues only", () => {
    const entry = {
      id: 'j_1',
      title: 'Fix the picker',
      state: 'needs decision',
    };
    const lanes = [
      {
        key: 'a',
        base: 'main',
        project: 'p_1',
        paused: true,
        entries: [entry, { id: 'j_2', state: 'landed' }],
      },
      { key: 'b', base: 'main', project: 'p_2', entries: [entry] },
    ];

    assert.deepEqual(
      waitingNow(lanes, 'p_1').map(item => item.title),
      ['The queue for main is paused', 'Fix the picker']
    );
  });
});
