/** @import { TestContext } from 'node:test' */
/** @import { TestDaemon } from '#test/types.d.ts' */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { setImmediate } from 'node:timers/promises';

import { VERSION } from '#core/version.mjs';
import { recordUsage, saveUsage } from '#executor/job-usage.mjs';
import { startTestDaemon } from '#test/daemon.mjs';
import { meet } from '#test/meet.mjs';
import { createProject, createTestServices } from '#test/services.mjs';
import { createTestSchema, DRIVERS, PG_URL } from '#test/stores.mjs';

import { RECORDS_PER_WRITE } from '../constants.mjs';
import { createClusterModule } from '../index.mjs';
import { getRecords, getSamples, getUsage } from '../queue.mjs';
import { createRecordBatch } from '../record-batch.mjs';
import { saveRecords } from '../record-save.mjs';
import { createRemoteQueueClient } from '../remote-queue.mjs';
import { nodeFrame } from '../tunnel/protocol.mjs';
import { createNodeToken } from './node-token.mjs';

const NODE = 'n_batch';

/** @param {number} inputTokens - Total so far
 * @returns {object[]} One model's usage */
const entries = inputTokens => [
  { model: 'claude-sonnet-4-6', inputTokens, outputTokens: 0 },
];

/** A lead, a joined node and its two leased jobs.
 * @param {TestContext} t - Cleanup
 * @param {string} [driver] - The lead's database
 * @param {typeof fetch} [way] - The node's way to the lead
 * @returns {Promise<{ lead: TestDaemon, token: string, client: ReturnType<typeof createRemoteQueueClient>, held: any, ended: any, post: (message: object) => Promise<Response> }>}
 * Both ends */
const cluster = async (t, driver = 'sqlite', way = globalThis.fetch) => {
  const schema = await (driver === 'postgres' && PG_URL
    ? createTestSchema(PG_URL)
    : null);
  const lead = await startTestDaemon({
    modules: [createClusterModule()],
    env: schema ? { VESPIARY_STORE_URL: schema.url } : {},
  });
  t.after(async () => {
    await lead.stop();
    await schema?.[Symbol.asyncDispose]();
  });
  await createProject(lead.services, 'demo');
  const { token } = await createNodeToken(lead, 'sat');
  const client = createRemoteQueueClient({
    primaryUrl: lead.url,
    token,
    fetch: way,
  });
  await client.join({ nodeId: NODE, name: 'sat', version: VERSION });
  const jobs = [];
  for (const title of ['held', 'ended']) {
    await lead.services.queue.enqueue(
      { project: 'demo', title, prompt: 'p', provider: 'claude' },
      { by: 'test' }
    );
    const job = await client.lease({ capacity: 2 });
    assert.ok(job);
    jobs.push(job);
  }
  const [held, ended] = jobs;
  /** @param {object} message - A batch
   * @returns {Promise<Response>} The lead's answer */
  const post = message =>
    lead.httpFetch('/api/v1/cluster/records', {
      method: 'POST',
      token,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(message),
    });

  return { lead, token, client, held, ended, post };
};

/** @param {TestDaemon} lead - Where to look
 * @param {string} id - Subject
 * @param {'job' | 'node' | 'orchestrator'} [kind] - Its kind
 * @returns {ReturnType<TestDaemon['services']['samples']['list']>} They */
const samplesOf = (lead, id, kind = 'job') =>
  lead.services.samples.list({ subjectKind: kind, subjectId: id });

/** @param {TestDaemon} lead - Where to look
 * @param {string} jobId - The job
 * @returns {Promise<number>} Its input tokens */
const tokensOf = async (lead, jobId) => {
  const totals = await lead.services.usage.totals({ jobId });

  return totals.inputTokens;
};

/** @param {{ id: string, leaseToken: string, provider: string }} job - Leased
 * @param {number} inputTokens - Total so far
 * @param {number} [at] - The node's time
 * @returns {{ snapshot: object } & Record<string, unknown>} A live usage report */
const reading = (job, inputTokens, at) => ({
  jobId: job.id,
  provider: job.provider,
  role: /** @type {const} */ ('swarm'),
  ...(at !== undefined && { at }),
  snapshot: {
    attempt: 'first',
    leaseToken: job.leaseToken,
    entries: entries(inputTokens),
  },
});

for (const driver of DRIVERS) {
  it(`${driver} saves a batch once, and only records of jobs the node holds`, async t => {
    const { lead, held, ended, post } = await cluster(t, driver);
    await lead.services.queue.cancel(ended.id, { by: 'test' });
    // The node's clock is hours behind; only the age of a record counts.
    const sentAt = 1_000_000;
    const message = {
      start: 'daemon-one',
      seq: 1,
      sentAt,
      samples: [
        { subjectKind: 'node', subjectId: NODE, at: sentAt - 5000, data: {} },
        { subjectKind: 'node', subjectId: 'n_other', at: sentAt, data: {} },
        { subjectKind: 'job', subjectId: held.id, at: sentAt, data: {} },
        { subjectKind: 'job', subjectId: ended.id, at: sentAt, data: {} },
        { subjectKind: 'job', subjectId: 'j_unknown', at: sentAt, data: {} },
      ],
      usage: [
        reading(ended, 7, sentAt),
        reading(held, 10, sentAt),
        reading({ ...held, id: 'j_unknown' }, 9, sentAt),
        {
          ...reading(held, 99, sentAt),
          snapshot: {
            attempt: 'first',
            leaseToken: 'stale',
            entries: entries(99),
          },
        },
      ],
    };

    const before = lead.daemon.ctx.clock.now();
    const answers = await Promise.all([post(message), post(message)]);
    const saved = [];
    for (const answer of answers) {
      assert.equal(answer.status, 200);
      const body = /** @type {{ saved: number }} */ (await answer.json());
      saved.push(body.saved);
    }
    assert.deepEqual(saved.toSorted(), [0, 3]);

    const node = await samplesOf(lead, NODE, 'node');
    assert.equal(node.length, 1);
    assert.ok(node[0] && node[0].at >= before - 5000);
    assert.ok(node[0].at <= lead.daemon.ctx.clock.now() - 5000);
    const own = await samplesOf(lead, held.id);
    assert.equal(own.length, 1);
    assert.equal(own[0]?.nodeId, NODE);
    for (const id of ['n_other', ended.id, 'j_unknown']) {
      const none = await samplesOf(lead, id, id === 'n_other' ? 'node' : 'job');
      assert.deepEqual(none, []);
    }
    const total1 = await tokensOf(lead, held.id);
    assert.equal(total1, 10);
    const total2 = await tokensOf(lead, ended.id);
    assert.equal(total2, 0);

    // An earlier number is a copy; a later one and another start are not.
    for (const [change, total] of /** @type {const} */ ([
      [{ seq: 2 }, 2],
      [{ seq: 1 }, 2],
      [{ start: 'daemon-two' }, 3],
      [{ seq: 2 }, 3],
    ])) {
      const answer = await post({
        ...message,
        usage: [],
        samples: [message.samples[2]],
        ...change,
      });
      assert.equal(answer.status, 200);
      const now = await samplesOf(lead, held.id);
      assert.equal(now.length, total, JSON.stringify(change));
    }
  });
}

for (const driver of DRIVERS) {
  it(`${driver} saves one of two copies that arrive at once`, async context => {
    await using t = await createTestServices({ driver });
    const ctx = { services: t.services, clock: t.clock };
    const mark = /** @type {[string, string]} */ ([
      'SELECT value FROM kv',
      'record-batches',
    ]);
    // The first batch of a node, then one of a node that has sent before.
    for (const seq of [1, 2]) {
      meet(context, t.store, [mark, [...mark]]);
      const message = {
        start: 'daemon-one',
        seq,
        sentAt: 1,
        usage: [],
        samples: [{ subjectKind: 'node', subjectId: NODE, data: {} }],
      };
      const answers = await Promise.all([
        saveRecords(ctx, NODE, message),
        saveRecords(ctx, NODE, message),
      ]);
      const saved = answers.map(answer => answer.saved);
      assert.deepEqual(saved.toSorted(), [0, 1], `batch ${seq}`);
      context.mock.restoreAll();
    }
    const samples = await t.services.samples.list({
      subjectKind: 'node',
      subjectId: NODE,
    });
    assert.equal(samples.length, 2);
  });
}

/** @param {TestDaemon} lead - Where
 * @param {string} token - The node's token
 * @param {string} path - Below the API's root
 * @param {object[]} records - What to send
 * @returns {Promise<Response>} The lead's answer */
const send = (lead, token, path, records) =>
  lead.httpFetch(`/api/v1/cluster/${path}`, {
    method: 'POST',
    token,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ records }),
  });

it('takes samples of the sending node and its jobs only, one by one too', async t => {
  const { lead, held, token } = await cluster(t);
  const forged = /** @type {const} */ ([
    { subjectKind: 'node', subjectId: 'n_other', data: {} },
    { subjectKind: 'orchestrator', subjectId: NODE, data: {} },
    { subjectKind: 'orchestrator', subjectId: 'n_other', data: {} },
  ]);
  for (const sample of forged) {
    const answer = await send(lead, token, 'samples', [sample]);
    assert.equal(answer.status, 403, JSON.stringify(sample));
    const saved = await samplesOf(lead, sample.subjectId, sample.subjectKind);
    assert.deepEqual(saved, []);
  }
  const answer = await send(lead, token, 'samples', [
    { subjectKind: 'node', subjectId: NODE, nodeId: 'n_other', data: {} },
    { subjectKind: 'job', subjectId: held.id, nodeId: 'n_other', data: {} },
  ]);
  assert.equal(answer.status, 200);
  const own = await samplesOf(lead, NODE, 'node');
  assert.equal(own[0]?.nodeId, NODE);
  const job = await samplesOf(lead, held.id);
  assert.equal(job[0]?.nodeId, NODE);
});

it('takes no orchestrator sample in a batch from a satellite', async t => {
  const { lead, post } = await cluster(t);
  const answer = await post({
    start: 'daemon-one',
    seq: 1,
    sentAt: 1,
    usage: [],
    samples: [{ subjectKind: 'orchestrator', subjectId: NODE, data: {} }],
  });
  assert.equal(answer.status, 200);
  const saved = await samplesOf(lead, NODE, 'orchestrator');
  assert.deepEqual(saved, []);

  // A member writes into the store itself, the leading one its pane too.
  await saveRecords(lead.daemon.ctx, NODE, {
    start: 'daemon-two',
    seq: 1,
    sentAt: 1,
    usage: [],
    samples: [{ subjectKind: 'orchestrator', subjectId: NODE, data: {} }],
  });
  const member = await samplesOf(lead, NODE, 'orchestrator');
  assert.equal(member.length, 1);
});

it("dates usage sent by itself by its own clock, not the node's", async t => {
  const { lead, held, token } = await cluster(t);
  const before = lead.daemon.ctx.clock.now();
  const answer = await send(lead, token, 'usage', [
    { ...reading(held, 5, 1000), nodeId: NODE },
  ]);
  assert.equal(answer.status, 200);
  const totals = await lead.services.usage.totals({ since: before });
  assert.equal(totals.inputTokens, 5);
});

it('leaves out samples too old to date, and keeps their usage', async t => {
  const { lead, held, post } = await cluster(t);
  const sentAt = 3 * 60 * 60 * 1000;
  const old = sentAt - 2 * 60 * 60 * 1000;
  const answer = await post({
    start: 'daemon-one',
    seq: 1,
    sentAt,
    samples: [
      { subjectKind: 'node', subjectId: NODE, at: old, data: {} },
      { subjectKind: 'node', subjectId: NODE, at: sentAt, data: {} },
    ],
    usage: [reading(held, 8, old)],
  });
  assert.equal(answer.status, 200);
  const saved = await samplesOf(lead, NODE, 'node');
  assert.equal(saved.length, 1);
  const total = await tokensOf(lead, held.id);
  assert.equal(total, 8);
});

it(
  'postgres never waits for a job while it holds another',
  { skip: !PG_URL },
  async context => {
    await using t = await createTestServices({ driver: 'postgres' });
    await createProject(t.services, 'demo');
    const jobs = [];
    for (const title of ['first', 'second']) {
      await t.services.queue.enqueue(
        { project: 'demo', title, prompt: 'p', provider: 'claude' },
        { by: 'test' }
      );
      const job = await t.services.queue.lease({ nodeId: NODE, capacity: 2 });
      assert.ok(job);
      jobs.push(job);
    }
    const [older, newer] = jobs.map(job => job.id).toSorted();
    assert.ok(older && newer);
    const message = {
      start: 'daemon-one',
      seq: 1,
      sentAt: 1,
      samples: [],
      usage: jobs.map(job => reading(job, 3, 1)),
    };
    const ctx = { services: t.services, clock: t.clock };
    meet(context, t.store, [
      ['FOR UPDATE', older],
      ['FOR UPDATE', newer],
    ]);
    /** @param {string} id - The job
     * @returns {Promise<unknown>} Its locked row */
    const lock = id =>
      t.store.get('SELECT id FROM jobs WHERE id = ? FOR UPDATE', [id]);
    // As whoever takes a fix and then the work it continues.
    const other = t.store.tx(async () => {
      await lock(newer);
      await lock(older);
    });

    const [batch, crossed] = await Promise.allSettled([
      saveRecords(ctx, NODE, message),
      other,
    ]);
    context.mock.restoreAll();

    assert.equal(crossed.status, 'fulfilled');
    if (batch.status === 'rejected') {
      // The node sends such a batch again and never drops it.
      assert.equal(batch.reason.code, 'E_UNAVAILABLE');
      // Its number is not taken, so the node sends it again.
      const again = await saveRecords(ctx, NODE, message);
      assert.equal(again.saved, 2);
    }
    const totals = await t.services.usage.totals({});
    assert.equal(totals.inputTokens, 6);
  }
);

it('lets a batch through the tunnel', () => {
  const frame = nodeFrame.safeParse({
    type: 'request',
    id: 1,
    method: 'POST',
    path: '/cluster/records',
    body: {},
  });
  assert.ok(frame.success);
});

it('takes no final usage in a batch', async t => {
  const { lead, held, post } = await cluster(t);
  const report = reading(held, 5, 1);
  const answer = await post({
    start: 'daemon-one',
    seq: 1,
    sentAt: 1,
    samples: [],
    usage: [{ ...report, snapshot: { ...report.snapshot, final: true } }],
  });
  assert.equal(answer.status, 400);
  const total3 = await tokensOf(lead, held.id);
  assert.equal(total3, 0);
});

/** A cluster whose node collects.
 * @param {TestContext} t - Cleanup
 * @param {typeof fetch} [way] - The node's way to the lead
 * @returns {ReturnType<typeof cluster>} The cluster */
const collecting = async (t, way) => {
  const set = await cluster(t, 'sqlite', way);
  set.client.records.start();
  t.after(() => set.client.records.stop());

  return set;
};

/** What the executor needs to save the usage of a job.
 * @param {Awaited<ReturnType<typeof cluster>>} set - The cluster
 * @returns {{ runtime: any, item: any }} The executor and its job */
const executor = ({ client, held }) => {
  const runtime = /** @type {any} */ ({
    usage: client.usage,
    ctx: { nodeId: NODE },
  });
  const item = /** @type {any} */ ({
    id: held.id,
    token: held.leaseToken,
    state: {
      attempt: 'first',
      usageRecorded: false,
      job: { provider: held.provider, agent: {} },
    },
  });

  return { runtime, item };
};

describe('a satellite that collects', () => {
  it('sends samples and the last reading of each attempt together', async t => {
    /** @type {string[]} */
    const paths = [];
    const { lead, client, held } = await collecting(t, (url, init) => {
      paths.push(new URL(String(url)).pathname);
      return fetch(url, init);
    });
    paths.length = 0;
    const sample = { subjectKind: 'job', subjectId: held.id, data: {} };
    const taken = lead.daemon.ctx.clock.now();
    await client.samples.record(sample);
    await client.samples.record(sample);
    await client.usage.record(reading(held, 10), { later: true });
    await client.usage.record(reading(held, 20), { later: true });
    assert.deepEqual(paths, []);
    const total4 = await tokensOf(lead, held.id);
    assert.equal(total4, 0);

    await client.records.flush();

    assert.deepEqual(paths, ['/api/v1/cluster/records']);
    const total5 = await tokensOf(lead, held.id);
    assert.equal(total5, 20);
    const saved = await samplesOf(lead, held.id);
    assert.equal(saved.length, 2);
    assert.ok(saved[0] && saved[0].at >= taken);
  });

  it('counts a batch once when its answer was lost', async t => {
    let lose = false;
    const { lead, client, held } = await collecting(t, async (url, init) => {
      const response = await fetch(url, init);
      if (lose && String(url).endsWith('/cluster/records')) {
        lose = false;
        throw new Error('connection reset');
      }
      return response;
    });
    const sample = { subjectKind: 'job', subjectId: held.id, data: {} };
    await client.samples.record(sample);
    lose = true;
    await client.records.flush();
    await client.samples.record(sample);
    await client.records.flush();
    await client.records.flush();

    const saved = await samplesOf(lead, held.id);
    assert.equal(saved.length, 2);
  });

  it('never saves a waiting reading after the final one', async t => {
    let away = true;
    const { lead, client, held } = await collecting(t, (url, init) => {
      if (away && String(url).endsWith('/cluster/records')) {
        return Promise.reject(new Error('offline'));
      }
      return fetch(url, init);
    });
    await client.usage.record(reading(held, 10), { later: true });
    await client.records.flush();
    const report = reading(held, 25);
    await client.usage.record(
      { ...report, snapshot: { ...report.snapshot, final: true } },
      { later: false }
    );
    away = false;
    await client.records.flush();

    const total6 = await tokensOf(lead, held.id);
    assert.equal(total6, 25);
  });

  it('holds back live usage of the executor, never its final one', async t => {
    const set = await collecting(t);
    const { runtime, item } = executor(set);
    await saveUsage(runtime, item, /** @type {any} */ (entries(10)));
    const total7 = await tokensOf(set.lead, set.held.id);
    assert.equal(total7, 0);

    await saveUsage(runtime, item, /** @type {any} */ (entries(30)), true);
    const total8 = await tokensOf(set.lead, set.held.id);
    assert.equal(total8, 30);
  });

  it('sends what waits before the result of a job that left no final usage', async t => {
    const set = await collecting(t);
    const { runtime, item } = executor(set);
    await saveUsage(runtime, item, /** @type {any} */ (entries(10)));

    await recordUsage(runtime, item, null);

    const total9 = await tokensOf(set.lead, set.held.id);
    assert.equal(total9, 10);
  });

  it('sends what waits when it stops, and every later record at once', async t => {
    const { lead, client, held } = await collecting(t);
    const sample = { subjectKind: 'job', subjectId: held.id, data: {} };
    await client.samples.record(sample);
    await client.records.stop();
    const stopped = await samplesOf(lead, held.id);
    assert.equal(stopped.length, 1);

    const id = await client.samples.record(sample);
    assert.ok(id);
  });
});

/** A batch of its own, with what it sends recorded.
 * @param {TestContext} t - Cleanup
 * @param {{ supported?: boolean, fail?: () => string | null }} [options]
 * @returns {{ batch: ReturnType<typeof createRecordBatch>, sent: any[], single: any[] }}
 * The batch and what left it */
const alone = (t, { supported = true, fail = () => null } = {}) => {
  /** @type {any[]} */
  const sent = [];
  /** @type {any[]} */
  const single = [];
  /** @param {unknown} input - One record
   * @returns {Promise<string>} Its id */
  const direct = async input => {
    single.push(input);
    return 'id';
  };
  const batch = createRecordBatch({
    send: async message => {
      const code = fail();
      if (code) {
        throw Object.assign(new Error(code), { code });
      }
      sent.push(structuredClone(message));
    },
    direct: { usage: direct, samples: direct },
    supported: () => supported,
  });
  batch.start();
  t.after(() => batch.stop());

  return { batch, sent, single };
};

describe('a record batch', () => {
  it('sends every record by itself to a receiver that takes no batches', async t => {
    const { batch, sent, single } = alone(t, { supported: false });
    await batch.samples.record({ subjectId: 'a' });
    await batch.usage.record(
      { jobId: 'j', snapshot: { attempt: 'first' } },
      { later: true }
    );
    await batch.flush();

    assert.equal(single.length, 2);
    assert.deepEqual(sent, []);
  });

  it('sends once enough records wait, in messages of a size the lead takes', async t => {
    const { batch, sent } = alone(t);
    for (let index = 0; index < 1100; index++) {
      await batch.samples.record({ subjectId: String(index) });
    }
    await batch.flush();
    await batch.flush();

    /** @type {string[]} */
    const ids = [];
    for (const message of sent) {
      for (const { subjectId } of message.samples) {
        ids.push(subjectId);
      }
    }
    assert.equal(ids.length, 1100);
    assert.equal(new Set(ids).size, 1100);
    assert.ok(sent.every(message => message.samples.length <= 500));
    assert.deepEqual(
      sent.map(message => message.seq),
      sent.map((_, index) => index + 1)
    );
  });

  it('saves a final reading only after the batch on its way', async t => {
    const way = Promise.withResolvers();
    /** @type {string[]} */
    const order = [];
    const batch = createRecordBatch({
      send: async () => {
        await way.promise;
        order.push('batch');
      },
      direct: {
        usage: async () => {
          order.push('final');
          return 'id';
        },
        samples: async () => 'id',
      },
    });
    batch.start();
    t.after(() => batch.stop());
    const report = { jobId: 'j', snapshot: { attempt: 'first' } };
    await batch.usage.record(report, { later: true });
    const flushed = batch.flush();
    await setImmediate();
    const final = batch.usage.record(report, { later: false });
    await setImmediate();
    assert.deepEqual(order, []);
    way.resolve(undefined);
    await Promise.all([flushed, final]);

    assert.deepEqual(order, ['batch', 'final']);
  });

  it('keeps a batch with its number until the receiver has it, and drops one it never takes', async t => {
    /** @type {string | null} */
    let code = 'E_UNAVAILABLE';
    const { batch, sent } = alone(t, { fail: () => code });
    await batch.samples.record({ subjectId: 'first' });
    await batch.flush();
    await batch.samples.record({ subjectId: 'second' });
    code = null;
    // One flush sends the old batch and what was collected since.
    await batch.flush();
    assert.deepEqual(
      sent.map(message => [message.seq, message.samples[0].subjectId]),
      [
        [1, 'first'],
        [2, 'second'],
      ]
    );

    code = 'E_INVALID';
    await batch.samples.record({ subjectId: 'refused' });
    await batch.flush();
    code = null;
    await batch.samples.record({ subjectId: 'after' });
    await batch.flush();
    assert.equal(sent.at(-1).samples[0].subjectId, 'after');
  });
});

it('collects for a standalone lead too, and saves a batch a part at a time', async t => {
  const { lead, held } = await cluster(t);
  const { ctx } = lead.daemon;
  const records = getRecords(ctx);
  assert.ok(records);
  t.after(() => records.stop());
  records.start();
  /** @type {number[]} */
  const writes = [];
  const { recordAll } = ctx.services.samples;
  ctx.services.samples.recordAll = inputs => {
    writes.push(inputs.length);
    return recordAll(inputs);
  };
  // The lead's own job: `held` is the joined node's.
  await lead.services.queue.enqueue(
    { project: 'demo', title: 'own', prompt: 'p', provider: 'claude' },
    { by: 'test' }
  );
  const own = await lead.services.queue.lease({ nodeId: ctx.nodeId });
  assert.ok(own);
  for (let n = 0; n < RECORDS_PER_WRITE + 2; n++) {
    await getSamples(ctx).record({
      subjectKind: 'job',
      subjectId: own.id,
      data: {},
    });
  }
  await getUsage(ctx).record(
    {
      jobId: own.id,
      nodeId: ctx.nodeId,
      provider: 'claude',
      role: 'swarm',
      snapshot: {
        leaseToken: own.leaseToken,
        attempt: 'first',
        entries: entries(10),
      },
    },
    { later: true }
  );
  const waiting = await samplesOf(lead, own.id);
  assert.deepEqual(waiting, []);

  await records.flush();

  // One flush sends all, and no transaction holds more than its share: the
  // usage report and samples up to the limit, then the rest.
  assert.deepEqual(writes, [RECORDS_PER_WRITE - 1, 3]);
  const saved = await samplesOf(lead, own.id);
  assert.equal(saved.length, RECORDS_PER_WRITE + 2);
  const counted = await tokensOf(lead, own.id);
  assert.equal(counted, 10);
  const others = await tokensOf(lead, held.id);
  assert.equal(others, 0);
});

it('collects for a member of a shared database', async t => {
  const { lead, held } = await cluster(t);
  const { ctx } = lead.daemon;

  const member = {
    config: { ...ctx.config, cluster: { ...ctx.config.cluster } },
    // A node of its own, so it has a batch of its own.
    services: { ...ctx.services },
    clock: ctx.clock,
    nodeId: NODE,
  };
  member.config.cluster.mode = 'member';
  const records = getRecords(member);
  assert.ok(records);
  records.start();
  t.after(() => records.stop());
  await getSamples(member).record({
    subjectKind: 'job',
    subjectId: held.id,
    data: {},
  });
  await getSamples(member).record({
    subjectKind: 'job',
    subjectId: 'j_unknown',
    data: {},
  });
  await getUsage(member).record(
    {
      jobId: held.id,
      nodeId: NODE,
      provider: held.provider,
      role: 'swarm',
      snapshot: { attempt: 'first', entries: entries(10) },
    },
    { later: true }
  );
  const waiting = await samplesOf(lead, held.id);
  assert.deepEqual(waiting, []);

  await records.flush();

  const saved = await samplesOf(lead, held.id);
  assert.equal(saved.length, 1);
  const total10 = await tokensOf(lead, held.id);
  assert.equal(total10, 10);
  const unknown = await samplesOf(lead, 'j_unknown');
  assert.deepEqual(unknown, []);

  // Without a lease token, only the node keeps the order.
  const report = {
    jobId: held.id,
    nodeId: NODE,
    provider: held.provider,
    role: 'swarm',
    snapshot: { attempt: 'first', entries: entries(20) },
  };
  await getUsage(member).record(report, { later: true });
  await getUsage(member).record(
    { ...report, snapshot: { ...report.snapshot, entries: entries(25) } },
    { later: false }
  );
  await records.flush();
  const total11 = await tokensOf(lead, held.id);
  assert.equal(total11, 25);
});
