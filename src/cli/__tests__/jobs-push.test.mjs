import assert from 'node:assert/strict';
import { Readable, Writable } from 'node:stream';
import { describe, it } from 'node:test';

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
    assert.match(
      shown.text(),
      /push:\s+branch not pushed: GH013: unverified signature/
    );

    const listed = capture();
    printJobTable(listed.out, {
      jobs: [job('GH013: unverified signature')],
      names: new Map(),
    });
    assert.match(listed.text(), /succeeded, not pushed/);
  });

  it('distinguishes keeping a branch local from a rejection', () => {
    const shown = capture();
    printJob(
      shown.out,
      { ...job(null), pushSkipped: 'project-disabled' },
      new Map()
    );
    assert.match(shown.text(), /this project keeps branches local/);
  });

  it('print no push line for a branch that is fine', () => {
    const shown = capture();
    printJob(shown.out, job(null), new Map());
    assert.doesNotMatch(shown.text(), /push:/);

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
