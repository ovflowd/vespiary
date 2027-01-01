import assert from 'node:assert/strict';
import { it } from 'node:test';

import { MINUTE_MS } from '#core/constants.mjs';
import { conflict } from '#core/errors.mjs';
import { createUpgradedServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

import { control } from '../control.mjs';
import { eachQueue } from '../each-queue.mjs';
import { processProject, tick } from '../processor.mjs';
import { readLane, saveLane } from '../state.mjs';
import {
  ADA,
  WAITS,
  queued,
  passes,
  entry,
  main,
  open,
  approve,
  choose,
  LAND,
  github,
} from './landing-rights-lab.mjs';
import { activateGrant } from './queue-lab.mjs';

for (const driver of DRIVERS) {
  it(`lands independent work past an unanswered request on ${driver}`, async () => {
    await using t = await createUpgradedServices({ driver });
    const repo = await queued(t, ['one', 'two', 'three'], {
      approvalMode: 'per-entry',
      checks: [['npm', 'test']],
      preparationConcurrency: 2,
      maxRetries: 0,
    });
    const old = await readLane(repo.ctx, repo.p);
    const lane = structuredClone(old);
    lane.entries[1].depends = [repo.ids.one];
    await saveLane(repo.ctx, old, lane);
    await passes(repo, 12);
    const first = await entry(repo);
    const dependent = await entry(repo, 'two');
    const third = await entry(repo, 'three');
    assert.ok(first.decisionRef);
    assert.equal(dependent.state, 'waiting');
    assert.ok(third.decisionRef);
    assert.equal(third.base, first.base);
    await choose(repo, 'ada', LAND, 'three');
    await passes(repo, 2);
    const landed = await entry(repo, 'three');
    assert.equal(landed.state, 'landed', landed.reason);
    await passes(repo);
    // Its request is about the reviewed change, so it stays open, and the work
    // is only built again once somebody approved it.
    const aside = await entry(repo);
    assert.equal(aside.decisionRef, first.decisionRef);
    assert.equal(aside.candidate, first.candidate);
    await choose(repo, 'ada', LAND);
    await passes(repo);
    const rebuilt = await entry(repo);
    assert.equal(rebuilt.state, 'landed', rebuilt.reason);
    assert.equal(rebuilt.base, landed.candidate);
    const unblocked = await entry(repo, 'two');
    assert.ok(unblocked.decisionRef);
  });

  it(`restarts work in progress when the earlier owner answers on ${driver}`, async () => {
    await using t = await createUpgradedServices({ driver });
    const repo = await queued(t, ['one', 'two'], {
      approvalMode: 'per-entry',
      maxRetries: 0,
    });
    for (let i = 0; i < 8; i++) {
      await passes(repo, 1);
      const requests = await open(repo);
      if (requests) {
        break;
      }
    }
    await passes(repo, 1);
    const started = await entry(repo, 'two');
    assert.equal(started.state, 'rebasing');
    await approve(repo, ADA);
    await passes(repo);
    const first = await entry(repo);
    const rebuilt = await entry(repo, 'two');
    assert.equal(first.state, 'landed');
    assert.equal(rebuilt.state, 'needs decision', rebuilt.reason);
    assert.equal(rebuilt.base, first.candidate);
  });
}

for (const approvalMode of ['standing', 'automatic']) {
  it(`lets independent work pass an owner-only fix under ${approvalMode} approval`, async () => {
    await using t = await createUpgradedServices();
    const repo = await queued(t, ['one', 'two'], {
      approvalMode,
      checks: [['npm', 'test']],
      preparationConcurrency: 2,
    });
    const old = await readLane(repo.ctx, repo.p);
    const lane = structuredClone(old);
    lane.entries[0].mergeFix = 'unconfirmed';
    await saveLane(repo.ctx, old, lane);
    await passes(repo, 18);
    const second = await entry(repo, 'two');
    const first = await entry(repo);
    assert.equal(second.state, 'landed');
    assert.equal(first.state, 'needs decision');
    // It stepped aside, so it is only built again once somebody approved it.
    assert.equal(first.aside, true);
    assert.ok(first.decisionRef);
    await choose(repo, 'ada', 'Land tested commit');
    await passes(repo, 16);
    const landed = await entry(repo);
    assert.equal(landed.state, 'landed');
  });
}

for (const waitForRequiredCI of [false, true]) {
  it(`names missing checks once and yields until they report (mandatory CI ${waitForRequiredCI})`, async () => {
    await using t = await createUpgradedServices();
    const repo = await queued(t, ['one', 'two'], {
      approvalMode: 'automatic',
      waitForRequiredCI,
    });
    const { answer } = await github(repo);
    answer.checks.push({ context: 'build', app_id: null });
    await activateGrant(repo, ADA);
    await passes(repo, 14);
    for (const name of ['one', 'two']) {
      const row = await entry(repo, name);
      assert.match(String(row.reason), /build.*vespiary\/\*\*.*vespiary-\*/);
    }
    const alerts = await t.services.eventsLog.list({ types: ['alert'] });
    for (const kind of ['merge.unseen-check', 'merge.missing-check']) {
      const warnings = alerts.filter(row => row.data.kind === kind);
      assert.equal(warnings.length, 1);
      assert.match(String(warnings[0].data.text), /build/);
    }
    answer.build = true;
    t.clock.advance(2 * MINUTE_MS);
    await passes(repo, 16);
    const done = await entry(repo);
    assert.equal(done.state, 'landed');
    await activateGrant(repo, ADA);
    const after = await t.services.eventsLog.list({ types: ['alert'] });
    assert.equal(
      after.filter(row => row.data.kind === 'merge.unseen-check').length,
      1
    );
  });
}

it('waits five minutes for a silent candidate and never treats owner approval as the missing report', async () => {
  await using t = await createUpgradedServices();
  const repo = await queued(t);
  const { answer } = await github(repo);
  answer.conclusion = undefined;
  await passes(repo);
  const before = await entry(repo);
  assert.match(String(before.reason), WAITS);
  t.clock.advance(5 * MINUTE_MS);
  await passes(repo);
  const missing = await entry(repo);
  assert.match(String(missing.reason), /not reported.*test/);
  await approve(repo, ADA);
  await passes(repo);
  const held = await main(repo);
  assert.equal(held, before.base);
  answer.conclusion = 'success';
  await passes(repo);
  const landed = await entry(repo);
  assert.equal(landed.state, 'landed');
});

it('still pauses for a red base when a candidate check is missing', async () => {
  await using t = await createUpgradedServices();
  const repo = await queued(t, ['one', 'two'], {
    waitForRequiredCI: true,
    pauseOnRedBase: true,
  });
  const base = await main(repo);
  repo.ctx.requiredChecks =
    async () => async (sha, _named, _selected, options) => {
      if (sha === base) {
        throw conflict('Required CI failed: build');
      }
      options?.observe?.({
        missing: [{ context: 'build', app_id: null }],
        reported: [],
        any: true,
      });
      return false;
    };
  await passes(repo);
  const lane = await readLane(repo.ctx, repo.p);
  assert.equal(lane.paused, true);
  const after = await main(repo);
  assert.equal(after, base);
});

for (const batchSize of [1, 2]) {
  const names = ['one', 'two'].slice(0, batchSize);

  it(`lands individually approved work once a pending protected check reports (batch size ${batchSize})`, async () => {
    await using t = await createUpgradedServices();
    const repo = await queued(t, names, {
      batchSize,
      waitForRequiredCI: false,
    });
    const { answer } = await github(repo);
    answer.conclusion = undefined;
    await passes(repo, 12);
    t.clock.advance(5 * MINUTE_MS);
    await passes(repo);
    const missing = await entry(repo);
    assert.match(String(missing.reason), /not reported.*test/);
    const tip = await entry(repo, names.at(-1));
    for (const name of names) {
      await approve(repo, ADA, name);
    }
    await passes(repo);
    const held = await main(repo);
    assert.equal(held, missing.base);

    answer.conclusion = null;
    await passes(repo);
    const landed = await main(repo);
    assert.equal(landed, tip.candidate);
    for (const name of names) {
      const row = await entry(repo, name);
      assert.equal(row.state, 'landed');
    }
  });

  it(`asks for individual approval when the last protected check is removed (batch size ${batchSize})`, async () => {
    await using t = await createUpgradedServices();
    const repo = await queued(t, names, {
      batchSize,
      waitForRequiredCI: false,
      requiredChecks: ['build'],
    });
    const { answer } = await github(repo);
    answer.conclusion = undefined;
    await passes(repo, 12);
    t.clock.advance(5 * MINUTE_MS);
    await passes(repo);
    const missing = await entry(repo);
    assert.match(String(missing.reason), /not reported.*test/);

    answer.checks = [];
    t.clock.advance(31 * MINUTE_MS);
    await passes(repo);
    for (const name of names) {
      const row = await entry(repo, name);
      assert.ok(row.decisionRef);
      assert.doesNotMatch(String(row.reason), /not reported.*test/);
      await approve(repo, ADA, name);
    }
    await passes(repo);
    const held = await main(repo);
    assert.equal(held, missing.base);
    answer.build = true;
    await passes(repo);
    for (const name of names) {
      const row = await entry(repo, name);
      assert.equal(row.state, 'landed');
    }
  });
}

for (const change of [
  'switch to per-entry approval',
  'remove the named candidate',
]) {
  it(`reconciles an open missing-check alert when you ${change}`, async () => {
    await using t = await createUpgradedServices();
    const repo = await queued(t, ['one', 'two'], { waitForRequiredCI: false });
    const { answer } = await github(repo);
    answer.checks.push({ context: 'build', app_id: null });
    await passes(repo, 14);
    const first = await entry(repo);
    const second = await entry(repo, 'two');
    const before = await t.services.eventsLog.recent({ alerts: 'open' });
    const original = before.filter(
      row => row.data.kind === 'merge.missing-check'
    );
    assert.equal(original.length, 1);
    assert.ok(String(original[0].data.text).includes(String(first.candidate)));

    if (change === 'switch to per-entry approval') {
      const { providerOverrides } = repo.p;
      await t.services.projects.update(repo.p.id, {
        providerOverrides: {
          ...providerOverrides,
          mergeQueue: { approvalMode: 'per-entry' },
        },
      });
      const project = await t.services.projects.get(repo.p.id);
      await processProject(repo.ctx, project);
    } else {
      await control(repo.ctx, { action: 'remove', id: first.id }, ADA, true);
    }
    const after = await t.services.eventsLog.recent({ alerts: 'open' });
    const missing = after.filter(
      row => row.data.kind === 'merge.missing-check'
    );
    if (change === 'switch to per-entry approval') {
      assert.equal(missing.length, 0);
    } else {
      assert.equal(missing.length, 1);
      assert.ok(
        String(missing[0].data.text).includes(String(second.candidate))
      );
    }
  });
}

for (const gap of [1, 61_000]) {
  it(`gives independent work a turn after a 61-second poll (worker gap ${gap} ms)`, async () => {
    await using t = await createUpgradedServices();
    const repo = await queued(t, ['one', 'two'], { waitForRequiredCI: true });
    const base = await main(repo);
    let completed = 0;
    repo.ctx.requiredChecks =
      async () => async (sha, _named, _selected, options) => {
        const first = await entry(repo);
        if (sha !== first.candidate || sha === base) {
          return true;
        }
        t.clock.advance(61_000);
        completed = t.clock.now();
        options?.observe?.({
          missing: [{ context: 'build', app_id: null }],
          reported: [{ context: 'test', app_id: null }],
          any: true,
        });
        return false;
      };
    for (let pass = 0; pass < 12; pass++) {
      await passes(repo, 1);
      const first = await entry(repo);
      if (first.checksWait?.missingAt !== undefined) {
        assert.equal(first.checksWait.missingAt, completed);
      }
      t.clock.advance(gap);
    }
    const second = await entry(repo, 'two');
    assert.ok(completed);
    assert.equal(second.state, 'landed');
  });
}

for (const { mode, batchSize, missingFirst, selected } of [
  { mode: 'standing', batchSize: 1, missingFirst: false, selected: false },
  { mode: 'standing', batchSize: 1, missingFirst: true, selected: false },
  { mode: 'standing', batchSize: 2, missingFirst: false, selected: false },
  { mode: 'standing', batchSize: 2, missingFirst: true, selected: false },
  { mode: 'per-entry', batchSize: 1, missingFirst: false, selected: true },
]) {
  it(`fails mandatory CI while build is absent (${mode}, batch size ${batchSize}, missing first ${missingFirst}, selected build ${selected})`, async () => {
    await using t = await createUpgradedServices();
    const repo = await queued(t, ['one', 'two'].slice(0, batchSize), {
      approvalMode: mode,
      waitForRequiredCI: true,
      batchSize,
      batchWaitSeconds: 0,
      requiredChecks: selected ? ['build'] : [],
    });
    const { answer } = await github(repo);
    if (!selected) {
      const build = { context: 'build', app_id: null };
      answer.checks.splice(missingFirst ? 0 : 1, 0, build);
    }
    answer.conclusion = 'failure';
    await passes(repo, 12);
    const failed = await entry(repo);
    assert.equal(failed.state, 'failed');
    assert.match(String(failed.reason), /Required CI failed: test/);
  });
}

for (const { mode, mandatory, batchSize, legacy } of [
  { mode: 'standing', mandatory: false, batchSize: 1, legacy: false },
  { mode: 'standing', mandatory: true, batchSize: 1, legacy: false },
  { mode: 'standing', mandatory: true, batchSize: 1, legacy: true },
  { mode: 'standing', mandatory: true, batchSize: 2, legacy: false },
  { mode: 'per-entry', mandatory: true, batchSize: 1, legacy: false },
]) {
  it(`keeps the missing build incident through HTTP 503 (${mode}, mandatory CI ${mandatory}, batch size ${batchSize}, legacy observation ${legacy})`, async () => {
    await using t = await createUpgradedServices();
    const repo = await queued(t, ['one', 'two'].slice(0, batchSize), {
      approvalMode: mode,
      waitForRequiredCI: mandatory,
      batchSize,
      batchWaitSeconds: 0,
    });
    const { answer } = await github(repo);
    answer.checks.push({ context: 'build', app_id: null });
    await passes(repo, 10);
    if (legacy) {
      const old = await readLane(repo.ctx, repo.p);
      const lane = structuredClone(old);
      assert.ok(lane.entries[0].checksWait);
      delete lane.entries[0].checksWait.missingReason;
      await saveLane(repo.ctx, old, lane);
    }
    const before = await t.services.eventsLog.recent({ alerts: 'open' });
    const original = before.find(
      row => row.data.kind === 'merge.missing-check'
    );
    assert.ok(original);
    assert.match(String(original.data.text), /build/);

    answer.status = 503;
    await passes(repo, 1);
    const after = await t.services.eventsLog.recent({ alerts: 'open' });
    const missing = after.filter(
      row => row.data.kind === 'merge.missing-check'
    );
    assert.deepEqual(
      missing.map(row => [row.id, row.data.text]),
      [[original.id, original.data.text]]
    );
    answer.status = 200;
    await passes(repo, 1);
    const recovered = await t.services.eventsLog.recent({ alerts: 'open' });
    const incident = recovered.find(
      row => row.data.kind === 'merge.missing-check'
    );
    assert.equal(incident?.id, original.id);
  });
}

for (const change of [
  'disable queue',
  'remove target',
  'disable branch pushes',
  'replace repository',
  'keep active target',
]) {
  it(`reconciles missing-check alerts against effective lanes (${change})`, async () => {
    await using t = await createUpgradedServices();
    const repo = await queued(t);
    const { answer } = await github(repo);
    answer.checks.push({ context: 'build', app_id: null });
    await passes(repo);
    const before = await t.services.eventsLog.recent({ alerts: 'open' });
    const original = before.find(
      row => row.data.kind === 'merge.missing-check'
    );
    assert.ok(original);
    const override = {
      'disable queue': { enabled: false },
      'remove target': { baseBranches: ['release'] },
      'disable branch pushes': {},
      'replace repository': {},
      'keep active target': {},
    }[change];
    assert.ok(override);
    const patch = {
      pushBranches: change !== 'disable branch pushes',
      source:
        change === 'replace repository' ? `${repo.p.source}-new` : undefined,
      providerOverrides: { ...repo.p.providerOverrides, mergeQueue: override },
    };
    if (patch.source !== undefined) {
      await assert.rejects(t.services.projects.update(repo.p.id, patch), {
        code: 'E_FORBIDDEN',
      });
    }
    /** @type {NonNullable<Parameters<typeof t.services.projects.update>[2]>} */
    const owner = {
      confirmLoosening: async ({ sentence }) => {
        assert.equal(change, 'replace repository');
        assert.match(sentence, /starts its merge queue empty/);
      },
    };
    await t.services.projects.update(repo.p.id, patch, owner);
    await tick(repo.ctx);
    await t.services.eventsLog.sweepAlerts();
    const after = await t.services.eventsLog.recent({ alerts: 'open' });
    const missing = after.filter(
      row => row.data.kind === 'merge.missing-check'
    );
    assert.deepEqual(
      missing.map(row => row.id),
      change === 'keep active target' ? [original.id] : []
    );

    /** @type {string[]} */
    const visited = [];
    await eachQueue(repo.ctx, async (_, project, base) => {
      if (project.id === repo.p.id) {
        visited.push(base);
      }
    });
    const expected = {
      'disable queue': [],
      'remove target': ['release'],
      'disable branch pushes': [],
      'replace repository': ['main'],
      'keep active target': ['main'],
    }[change];
    assert.deepEqual(visited, expected);

    if (change !== 'keep active target') {
      await t.services.projects.update(
        repo.p.id,
        {
          pushBranches: true,
          source: repo.p.source,
          providerOverrides: { ...repo.p.providerOverrides, mergeQueue: {} },
        },
        owner
      );
      t.clock.advance(MINUTE_MS);
      await tick(repo.ctx);
      const restored = await t.services.eventsLog.recent({ alerts: 'open' });
      const incident = restored.find(
        row => row.data.kind === 'merge.missing-check'
      );
      assert.ok(incident);
      assert.notEqual(incident.id, original.id);
      assert.equal(incident.data.text, original.data.text);
    }
  });
}

for (const change of ['bisect a failed batch', 'remove its last member']) {
  it(`closes the missing-check incident when a batch changes tip (${change})`, async () => {
    await using t = await createUpgradedServices();
    const repo = await queued(t, ['one', 'two'], {
      waitForRequiredCI: true,
      batchSize: 2,
      batchWaitSeconds: 0,
    });
    const { answer } = await github(repo);
    answer.checks.push({ context: 'build', app_id: null });
    await passes(repo, 10);
    const leader = await entry(repo);
    const tip = await entry(repo, 'two');
    const before = await t.services.eventsLog.recent({ alerts: 'open' });
    const incident = before.find(
      row => row.data.kind === 'merge.missing-check'
    );
    assert.equal(leader.checksWait?.candidate, tip.candidate);
    assert.ok(incident);
    assert.match(String(incident.data.text), /build/);

    if (change === 'bisect a failed batch') {
      answer.conclusion = 'failure';
      await passes(repo, 1);
      const probing = await entry(repo);
      assert.equal(probing.batch?.probe, 1);
    } else {
      await control(repo.ctx, { action: 'remove', id: tip.id }, ADA, true);
    }
    const after = await t.services.eventsLog.recent({ alerts: 'open' });
    assert.ok(!after.some(row => row.id === incident.id));

    answer.conclusion = 'success';
    await passes(repo, 5);
    const current = await entry(repo);
    const reports = await t.services.eventsLog.recent({ alerts: 'open' });
    assert.equal(current.checksWait?.candidate, current.candidate);
    assert.ok(
      reports.some(
        row =>
          row.data.kind === 'merge.missing-check' &&
          String(row.data.text).includes(String(current.candidate))
      )
    );
  });
}

it('holds a legacy cross-branch entry through retry until a person approves the tested candidate', async () => {
  await using t = await createUpgradedServices();
  const repo = await queued(t);
  const before = await main(repo);
  await t.store.run("UPDATE jobs SET base_ref='integration' WHERE id=?", [
    repo.ids.one,
  ]);
  const lane = await readLane(repo.ctx, repo.p);
  const failed = structuredClone(lane);
  failed.entries[0].state = 'failed';
  await saveLane(repo.ctx, lane, failed);
  await control(repo.ctx, { action: 'retry', id: repo.ids.one }, ADA, true);
  await passes(repo);
  const held = await entry(repo);
  assert.equal(held.state, 'needs decision');
  const current = await main(repo);
  assert.equal(current, before);
  const request = await t.services.approvals.get(String(held.decisionRef));
  assert.match(String(request.detail.context), /integration.*main/);
  await approve(repo, ADA);
  await passes(repo);
  const landed = await entry(repo);
  assert.equal(landed.state, 'landed');
});

for (const missingFirst of [false, true]) {
  it(`asks a person when a protected check failed while another never reports (missing first ${missingFirst})`, async () => {
    await using t = await createUpgradedServices();
    const repo = await queued(t);
    const { answer } = await github(repo);
    const build = { context: 'build', app_id: null };
    answer.checks.splice(missingFirst ? 0 : 1, 0, build);
    await passes(repo);
    answer.conclusion = 'failure';
    t.clock.advance(6 * MINUTE_MS);
    await passes(repo, 16);
    const stopped = await entry(repo);
    assert.equal(stopped.state, 'needs decision');
    assert.match(String(stopped.reason), /Required CI failed: test/);
    assert.equal(stopped.checksWait?.missingAt, undefined);
    const asked = await open(repo);
    assert.equal(asked, 1);
    const alerts = await t.services.eventsLog.recent({ alerts: 'open' });
    assert.ok(!alerts.some(row => row.data.kind === 'merge.missing-check'));
  });
}
