import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { askedBy, contributors } from '#git/contributors.mjs';
import { startTestDaemon } from '#test/daemon.mjs';
import { connect, ok } from '#test/mcp-client.mjs';
import { createProject, createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

import { createMcpModule } from '../index.mjs';

/** @import { ModuleContext } from '#src/types.d.ts' */

const bug = {
  file: 'src/queue.mjs',
  symbol: 'take',
  class: 'wrong-result',
  severity: 'medium',
  problem: 'take returns the newest entry, it should return the oldest',
};

const everything = { projects: null, private: true };

/** @param {ModuleContext} ctx - Daemon
 * @param {{id:string,createdBy:string}} fix - Fix job
 * @returns {Promise<string[][]>} Its contributors, and who asked for it */
async function peopleOf(ctx, fix) {
  const work = { id: fix.id, author: fix.createdBy, requester: 'merge-queue' };
  const lane = { entries: [] };
  const people = await contributors(ctx, lane, work);
  const asked = await askedBy(ctx, lane, [/** @type {any} */ (work)]);
  return [people, asked.names];
}

for (const whose of /** @type {const} */ (['their message', 'their job'])) {
  it(`keeps who may not approve with the bug of ${whose}`, async t => {
    const d = await startTestDaemon({ modules: [createMcpModule()] });
    t.after(() => d.stop());
    const { services } = d;
    const project = await createProject(services);
    const quinn = await services.people.create({
      name: 'Quinn',
      groups: [{ group: 'triage', projects: null }],
    });
    const work = { project: project.id, title: 'Work', prompt: 'Work' };
    const byQuinn = { by: `person:${quinn.id}` };
    let from = { personId: quinn.id };
    if (whose === 'their job') {
      const asking = await services.queue.enqueue(work, byQuinn);
      from = /** @type {any} */ ({ jobId: asking.id });
    }
    const request = await services.requests.post({
      title: 'Wrong order',
      text: 'Please fix it.',
      fromLabel: 'Quinn',
      source: 'chat',
      ...from,
    });
    const token = await services.tokens.create({
      label: 'orchestrator',
      role: 'orchestrator',
    });
    const orchestrator = await connect(d.url, token.token);
    t.after(() => orchestrator.close());

    const filed = await ok(orchestrator, 'followups_add', {
      ...bug,
      project: 'demo',
      request_id: request.id,
    });
    assert.equal(filed.data.rule, 'noticed');
    // No request is named for the fix.
    const queued = await ok(orchestrator, 'followups_clean_up', {
      project: 'demo',
    });

    const fix = await services.jobs.get(queued.data.jobId);
    const found = await peopleOf(d.daemon.ctx, fix);
    assert.deepEqual(found, [[`person:${quinn.id}`], [`person:${quinn.id}`]]);
  });
}

for (const driver of DRIVERS) {
  describe(`who reported a bug (${driver})`, () => {
    it('keeps everyone, also for a bug already on record', async () => {
      await using t = await createTestServices({ driver });
      const { followups, jobs } = t.services;
      const project = await createProject(t.services);
      const filing = {
        project,
        job: null,
        bug: { ...bug, line: 1 },
        rule: 'noticed',
      };
      await followups.add({ ...filing, asker: 'person:one' });
      await followups.add({ ...filing, asker: 'person:two' });
      await followups.add({ ...filing, asker: 'person:one' });

      const { jobId } = await followups.cleanUp(everything, project.id, {
        by: 'vespiary',
      });

      const fix = await jobs.get(jobId);
      assert.deepEqual(fix.metadata.filedFor, ['person:one', 'person:two']);
      assert.deepEqual(fix.metadata.filedBy, []);
    });
  });
}
