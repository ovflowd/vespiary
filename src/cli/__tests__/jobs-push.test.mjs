import assert from 'node:assert/strict';
import { Readable, Writable } from 'node:stream';
import { describe, it } from 'node:test';

import { savedText } from '#web/lib/push-outcome.mjs';

import { printJob, printJobTable } from '../jobs.mjs';
import { createOutput } from '../output.mjs';

/**
 * An output layer that keeps what it prints.
 *
 * @returns {{ out: ReturnType<typeof createOutput>, text: () => string }} The
 * output and everything written to stdout
 */
const capture = () => {
  /** @type {string[]} */
  const lines = [];
  const io = {
    stdin: Object.assign(Readable.from([]), { isTTY: false }),
    stdout: new Writable({
      write(chunk, _encoding, callback) {
        lines.push(String(chunk));
        callback();
      },
    }),
    stderr: new Writable({
      write: (_chunk, _encoding, callback) => callback(),
    }),
    env: {},
    cwd: '/',
    interactive: false,
  };

  return { out: createOutput(io), text: () => lines.join('') };
};

/**
 * A succeeded job.
 *
 * @param {string | null} pushError - Why its branch was not pushed
 * @returns {any} The job
 */
const job = pushError => ({
  id: 'j_1',
  title: 'Add a file',
  state: 'succeeded',
  projectId: 'p_1',
  kind: 'task',
  provider: 'claude',
  model: null,
  mode: 'rw',
  priority: 0,
  attempts: 1,
  maxAttempts: 1,
  labels: [],
  createdAt: 1,
  createdBy: 'test',
  updatedAt: 1,
  error: null,
  resultSummary: 'Done.',
  pushError,
});

describe('jobs whose branch was not pushed', () => {
  it('say so with the reason in `jobs show` and in the state of `jobs ls`', () => {
    const shown = capture();
    printJob(shown.out, job('GH013: unverified signature'), new Map());
    assert.match(shown.text(), /state:\s+succeeded, not pushed\n/);
    assert.match(shown.text(), /not pushed:\s+GH013: unverified signature\n/);
    assert.doesNotMatch(shown.text(), /saved on:|next step:/);

    const listed = capture();
    printJobTable(listed.out, {
      jobs: [job('GH013: unverified signature')],
      names: new Map(),
    });
    assert.match(listed.text(), /succeeded, not pushed/);
  });

  it('names the node with the work, the reason and the step for that cause', () => {
    const shown = capture();
    const pushError = savedText({
      node: 'n1',
      reason: 'git transport failed: certificate not trusted',
    });
    printJob(shown.out, job(pushError), new Map());
    const text = shown.text();
    assert.match(text, /saved on:\s+node n1\n/);
    assert.match(
      text,
      /not pushed:\s+git transport failed: certificate not trusted\.\n/
    );
    assert.match(text, /next step:\s+.*trust store.*docs\/git-hosts\.md/);
    assert.doesNotMatch(text, /Sign in/);
  });

  it('distinguishes keeping a branch local from a rejection', () => {
    const shown = capture();
    printJob(
      shown.out,
      { ...job(null), pushSkipped: 'project-disabled' },
      new Map()
    );
    assert.match(
      shown.text(),
      /not pushed:\s+This project keeps branches local\.\nnext step:\s+Turn on pushing/
    );
  });

  it('print no push line for a branch that is fine', () => {
    const shown = capture();
    printJob(shown.out, job(null), new Map());
    assert.doesNotMatch(shown.text(), /not pushed|next step:/);

    const listed = capture();
    printJobTable(listed.out, { jobs: [job(null)], names: new Map() });
    assert.doesNotMatch(listed.text(), /not pushed/);
  });
});

it('says in `jobs show` which account a queued job waits for and until when', () => {
  const queued = { ...job(null), accountHold: 'account Work is usage limited' };
  const known = capture();
  printJob(
    known.out,
    { ...queued, accountHoldUntil: Date.now() + 2 * 60 * 60_000 },
    new Map()
  );
  assert.match(
    known.text(),
    /account hold:\s+account Work is usage limited, ends in 2h/
  );
  const unknown = capture();
  printJob(unknown.out, queued, new Map());
  assert.match(
    unknown.text(),
    /account hold:\s+account Work is usage limited\n/
  );
});
