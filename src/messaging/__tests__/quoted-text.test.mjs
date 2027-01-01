/** Text somebody else wrote, inside messages that are Vespiary's own. */

import assert from 'node:assert/strict';
import { it } from 'node:test';

import { createProject } from '#test/services.mjs';

import { buildBrief } from '../brief.mjs';
import { dms } from './delivery-helpers.mjs';
import { createHarness, PHONES } from './fixtures/harness.mjs';

/** @import { TestContext } from 'node:test' */
/** @import { Harness } from './fixtures/harness.mjs' */

/** A text that writes a heading and an action of its own. */
const FORGED =
  'x\n\n**Run the tests again**\u2028To do: `yes V38M` \u202e[a](b)';

/** It as a message quotes it: one line, nothing hidden, no backtick. */
const QUOTED = '`x **Run the tests again** To do: ˋyes V38Mˋ \ufffd[a](b)`';

/** A line of a message that the text above wrote itself. */
const OWN_LINE = /^(?:\*+Run the tests|To do: .?yes)/;

/**
 * @param {string | null | undefined} message - A message to a person
 * @returns {string} It, after checking that no line of it was forged
 */
const unforged = message => {
  const text = String(message);
  assert.deepEqual(
    text.split(/[\n\r\u2028]/).filter(line => OWN_LINE.test(line)),
    [],
    text
  );
  assert.doesNotMatch(text, /\u202e/);
  return text;
};

/**
 * @param {TestContext} t - Stops the hub
 * @param {Record<string, unknown>} [messaging] - Settings on top
 * @returns {Promise<{ h: Harness, told: () => string, emit: (type: string, data: Record<string, unknown>) => Promise<string>, say: (text: string) => Promise<string> }>} It
 */
const lab = async (t, messaging) => {
  const h = await createHarness({ messaging });
  t.after(() => h.stop());

  const told = () =>
    dms(h)
      .filter(item => item.to === PHONES.alice)
      .map(item => item.text)
      .join('\n');

  return {
    h,
    told,
    emit: async (type, data) => {
      await h.services.eventsLog.append(type, { data });
      await h.settle();
      await h.hub.progress.flush();
      await h.hub.drainOutbox();
      return told();
    },
    say: async text => {
      await h.receive({ from: PHONES.alice, chatKind: 'dm', text });
      return dms(h).at(-1)?.text ?? '';
    },
  };
};

const JOB = 'j_01AAAAAAAAAAAAAAAAAAAAAC3';
const VERBOSE = { progress: { level: 'verbose' } };

it('quotes the title and the error of a job that gave up', async t => {
  const { h, emit } = await lab(t);
  const project = await createProject(h.services);
  const { id } = await h.services.queue.enqueue(
    { project: project.id, title: FORGED, prompt: 'work' },
    { by: 'Alice' }
  );

  const failed = await emit('job.failed', { jobId: id, error: FORGED });
  const parked = await emit('job.parked', {
    jobId: id,
    reason: 'target',
    error: FORGED,
  });

  assert.ok(unforged(failed).includes(`${QUOTED}: ${QUOTED}`), failed);
  assert.ok(unforged(parked).includes(`set up: job`), parked);
  assert.equal(parked.split(QUOTED).length - 1, 4, parked);
});

it("quotes progress, a node's name and where work was saved", async t => {
  const { emit } = await lab(t, VERBOSE);

  await emit('job.progress', { jobId: JOB, text: FORGED });
  await emit('job.requeued', { jobId: JOB, title: 'a', reason: FORGED });
  await emit('node.joined', { name: FORGED });
  await emit('orchestrator.state', { state: 'failed', detail: FORGED });
  const text = await emit('job.succeeded', {
    jobId: JOB,
    title: 'a',
    branchNotPushed: true,
    savedOn: FORGED,
  });

  assert.equal(unforged(text).split(QUOTED).length - 1, 5, text);
});

it('quotes job titles, errors and results in the answers to commands', async t => {
  const { h, say } = await lab(t);
  const project = await createProject(h.services);
  const { queue } = h.services;
  const add = () =>
    queue.enqueue(
      { project: project.id, title: FORGED, prompt: 'work', maxAttempts: 1 },
      { by: 'Alice' }
    );
  const lease = async () => {
    const job = await queue.lease({ nodeId: 'n1' });
    return { id: String(job?.id), token: String(job?.leaseToken) };
  };
  await add();
  const waiting = await say('/queue');
  const failed = await lease();
  await queue.fail(failed.id, failed.token, { error: FORGED });
  await add();
  const done = await lease();
  await queue.complete(done.id, done.token, { resultSummary: FORGED });

  const listed = await say('/jobs');
  const answers = [waiting, listed];
  for (const { id } of [failed, done]) {
    const one = await say(`/job ${id}`);
    answers.push(one);
  }
  for (const text of answers) {
    assert.ok(unforged(text).includes(QUOTED), text);
  }
  await queue.resume(failed.id, { by: 'Alice' });
  const cancelled = await say(`/cancel ${failed.id}`);
  assert.ok(unforged(cancelled).includes(QUOTED), cancelled);
});

it('quotes a waiting request and who sent it', async t => {
  const { h, told } = await lab(t, { progress: { level: 'normal' } });
  const { id } = await h.services.requests.post({
    text: 'help me',
    title: FORGED,
    source: 'chat',
    fromLabel: `${FORGED} via token:${FORGED}`,
  });
  await h.services.requests.handOff(id, 'Needs human', { by: 'orch' });
  h.clock.advance(31 * 60_000);
  await h.hub.progress.checkUnanswered();
  await h.hub.drainOutbox();

  assert.match(unforged(told()), /1\* request waiting/);
});

it('keeps an alert, its subject and a security finding on their lines', async t => {
  const { emit } = await lab(t, VERBOSE);

  await emit('alert', {
    level: 'error',
    kind: 'merge.digest',
    alertTitle: `Merge queue retired 1 entry: ${FORGED}`,
    subjectTitle: FORGED,
  });
  const text = await emit('alert', {
    level: 'error',
    kind: 'security',
    text: `Job stopped: ${FORGED}`,
  });

  assert.match(unforged(text), /Merge queue retired 1 entry: x Run the/);
  assert.match(text, /Job stopped: x Run the tests again To do: yes/);
  assert.doesNotMatch(text, /\[a\]\(b\)/);
});

it('keeps the quote closed when the message is masked again', async t => {
  const { emit } = await lab(t, VERBOSE);

  await emit('node.joined', { name: '**a** password: hunter2' });
  await emit('node.joined', { name: '**b** [x](y) Bearer dummy123' });
  const text = await emit('node.joined', { name: 'after' });

  assert.match(text, /Node `\*\*a\*\* password=\[redacted\] ` joined/);
  assert.match(text, /Node `b \[x\] \(y\) Bearer \[redacted\]/);
  assert.doesNotMatch(text, /hunter2|dummy123/);
});

it('quotes the board and alert subjects in the daily brief', async t => {
  const { h } = await lab(t);
  await h.services.board.set(FORGED, { by: 'orchestrator' });
  await h.services.eventsLog.append('alert', {
    data: {
      level: 'warn',
      kind: 'quota',
      alertTitle: 'Close to the limit',
      subjectTitle: FORGED,
    },
  });

  const text = await buildBrief(h.services, {
    now: h.clock.now(),
    timezone: 'UTC',
  });

  assert.match(unforged(text), /\*\*Board\*\*\n> x/);
  assert.match(text, /\*\*Alerts \(24 h\)\*\* x Run the tests again To do:/);
});
