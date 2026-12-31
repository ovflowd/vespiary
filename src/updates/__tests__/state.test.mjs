import assert from 'node:assert/strict';
import { it, mock } from 'node:test';

import { createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

import {
  deleteRequest,
  getReport,
  getRequest,
  replaceRequest,
  saveReport,
  saveRequest,
} from '../state.mjs';

/** @import { NodeReport, UpdateRequest } from '../types.d.ts' */

/** @type {NodeReport} */
const report = {
  nodeId: 'n_desk',
  checkedAt: 1,
  latestCheckedAt: null,
  items: [],
  last: null,
};
/** @type {UpdateRequest} */
const request = {
  id: 'u_1',
  nodeId: 'n_desk',
  target: 'vespiary',
  version: '2.0.0',
  mode: 'after-drain',
  requestedBy: 'owner',
  requestedAt: 1,
  drained: false,
  state: 'waiting',
};

it('tells open pages about each write that changed something', async () => {
  await using t = await createTestServices();
  const { services } = t;
  /**
   * Counts the signals since the last call.
   *
   * @returns {number} The signals counted since the last call.
   */
  const signals = () => {
    const { length } = t.eventsOf('data.changed');
    t.recorded.length = 0;
    return length;
  };

  await saveReport(services, report);
  assert.equal(signals(), 1);
  await saveReport(services, { ...report });
  assert.equal(signals(), 0, 'the same report');
  await saveRequest(services, request);
  assert.equal(signals(), 1);
  const running = { ...request, state: /** @type {const} */ ('running') };
  await replaceRequest(services, request, running);
  assert.equal(signals(), 1);
  await replaceRequest(services, request, undefined);
  assert.equal(signals(), 0, 'another one was stored meanwhile');
  await deleteRequest(services, request.nodeId);
  assert.equal(signals(), 1);
});

it(
  'writes nothing when the other members cannot be told',
  { skip: !DRIVERS.includes('postgres') && 'only members share a store' },
  async () => {
    await using t = await createTestServices({ driver: 'postgres' });
    const { services, store } = t;
    await saveRequest(services, request);
    const { run } = store;
    mock.method(
      store,
      'run',
      (/** @type {string} */ sql, /** @type {any[]} */ params) =>
        params?.[0] === 'changes'
          ? Promise.reject(new Error('connection lost'))
          : run.call(store, sql, params)
    );

    await assert.rejects(saveReport(services, report), /connection lost/);
    const unsaved = await getReport(services, report.nodeId);
    assert.equal(unsaved, null);
    const running = { ...request, state: /** @type {const} */ ('running') };
    for (const write of [
      () => saveRequest(services, running),
      () => replaceRequest(services, request, running),
      () => deleteRequest(services, request.nodeId),
    ]) {
      await assert.rejects(write, /connection lost/);
    }
    const kept = await getRequest(services, request.nodeId);
    assert.deepEqual(kept, request);
  }
);
