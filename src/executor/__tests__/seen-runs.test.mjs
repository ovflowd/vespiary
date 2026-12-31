/** @import { TestContext } from 'node:test' */
/** @import { CheckRun } from '../check-report.mjs' */
/** @import { AgentIo, JobStatus, WrapperRun } from '../types.d.ts' */

import assert from 'node:assert/strict';
import { hash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { it } from 'node:test';

import { z } from 'zod';

import { completeBody, failBody } from '#cluster/schemas.mjs';
import { tempDirectory } from '#test/temp.mjs';

import { checkCommand } from '../check-command.mjs';
import {
  checkNote,
  checkRunsSchema,
  compactTests,
  evidenceOf,
  seenRunsSchema,
  withoutSeen,
} from '../check-report.mjs';
import { signStatus } from '../job-files.mjs';
import { jobStatusSchema, launchSpecSchema } from '../schemas.mjs';
import { createSupervisor } from '../supervisor.mjs';

const RED = join(
  import.meta.dirname,
  '../../__tests__/fixtures/seen/node-26-red.txt'
);
/** Prints what Node printed, and ends as Node did. */
const printsRed = [
  process.execPath,
  '-e',
  `process.stdout.write(require('node:fs').readFileSync(${JSON.stringify(RED)}));process.exitCode=1`,
];
const xml = '<testsuite><testcase file="a.js" name="one"/></testsuite>';
const printsXml = [
  process.execPath,
  '-e',
  `console.log(${JSON.stringify(xml)})`,
];

/** The most that a check can say.
 * @param {number} [index]
 * @returns {CheckRun} */
const full = (index = 0) => ({
  index,
  command: 'test',
  durationMs: 1,
  code: 1,
  reason: 'exit',
  seen: {
    format: 'node',
    ran: 25,
    failed: 20,
    flaky: 0,
    tests: Array.from({ length: 25 }, (_, n) => ({
      id: hash('sha256', `${index} ${n}`),
      file: 'f'.repeat(400),
      name: '✖'.repeat(300),
      result: n < 20 ? 'failed' : 'passed',
      durationMs: 31_000,
    })),
  },
});
/** @returns {CheckRun} With a report that decides */
const reported = () => ({
  index: 1,
  command: 'report',
  durationMs: 1,
  code: 0,
  reason: 'exit',
  compact: compactTests([
    { id: 'a'.repeat(64), file: 'a.js', name: 'a', status: 'passed' },
  ]),
});
/** @param {unknown} value
 * @returns {number} */
const sizeOf = value => Buffer.byteLength(JSON.stringify(value));

/** @param {TestContext} t - Test
 * @param {typeof checkCommand} [check] - What to run them with
 * @param {string} [folder] - Where a stop is asked for
 * @returns {Promise<(command:string[],more?:{runs?:CheckRun[],reader?:'junit',mask?:(text:string)=>string,seenMs?:number})=>Promise<CheckRun>>} Runs a check after earlier ones */
async function runner(t, check = checkCommand, folder = '') {
  const dir = await tempDirectory('vsp-seen-');
  const supervisor = createSupervisor({
    cancelGraceMs: 100,
    stopFile: join(folder || dir.path, 'stop'),
  });
  t.after(async () => {
    supervisor[Symbol.dispose]();
    await dir[Symbol.asyncDispose]();
  });
  const output = /** @type {AgentIo['output']} */ (
    /** @type {unknown} */ ({ write: () => true })
  );
  return async (command, { runs = [], reader, seenMs, mask = String } = {}) => {
    const run = /** @type {WrapperRun} */ (
      /** @type {unknown} */ ({
        env: { PATH: process.env.PATH },
        checkDirs: { HOME: dir.path, TMPDIR: dir.path },
        mask: { mask },
        checkRuns: runs,
        seenMs,
        spec: { cwd: dir.path, checks: [command], readers: [reader ?? null] },
      })
    );
    const { record } = await check({ run, supervisor, output }, 0);
    return record;
  };
}

it('names the tests of a check without a reader, and only of such a check', async t => {
  const next = await runner(t);
  const seen = await next(printsRed);
  assert.equal(seen.code, 1);
  assert.equal(seen.seen?.failed, 3);
  assert.equal(evidenceOf(seen), undefined);
  assert.deepEqual(seenRunsSchema.parse([seen])[0].seen, seen.seen);
  const read = await next(printsRed, { reader: 'junit' });
  assert.equal(read.seen, undefined);
  const report = await next(printsXml, { reader: 'junit' });
  assert.ok(report.compact);
  assert.equal(report.seen, undefined);
});

it('reads Vitest from both of its streams', async t => {
  const next = await runner(t);
  const files = ['vitest-5-red', 'vitest-5-red-errors'].map(name =>
    RED.replace('node-26-red', name)
  );
  const [, , script] = printsRed;
  const both = script
    .replace(JSON.stringify(RED), JSON.stringify(files[0]))
    .replace(
      ';',
      `;process.stderr.write(require('node:fs').readFileSync(${JSON.stringify(files[1])}));`
    );
  const { seen, code } = await next([process.execPath, '-e', both]);
  assert.deepEqual([code, seen?.format, seen?.failed], [1, 'vitest', 6]);
  assert.equal(seen?.tests.length, 4);
});

it('an error while reading changes nothing about the check', async t => {
  const next = await runner(t);
  const record = await next(printsRed, {
    mask: text => {
      if (text.includes('discount')) {
        throw new Error('no mask');
      }
      return text;
    },
  });
  assert.deepEqual([record.code, record.reason], [1, 'exit']);
  assert.equal(record.seen, undefined);
  assert.equal(record.oversize, undefined);
});

it('does not count the reading as time of the check', async t => {
  t.mock.module(new URL('../seen-tests.mjs', import.meta.url).href, {
    namedExports: {
      /** @returns {object} A reader that says it took a minute */
      seenTests: () => ({
        output: () => {},
        error: () => {},
        spentMs: () => 60_000,
        heldUpMs: () => 60_000,
        end: () => {},
      }),
    },
  });
  const path = '../check-command.mjs?slow-reading';
  /** @type {{checkCommand:typeof checkCommand}} */
  const slow = await import(path);
  const next = await runner(t, slow.checkCommand);
  const record = await next([process.execPath, '-e', '']);
  assert.equal(record.durationMs, 0);
});

it('counts all the time that the check itself took', async t => {
  const next = await runner(t);
  // Reading this takes longer than the check goes on after it.
  const prints = `process.stdout.write('✔ a (1ms)\\n'.repeat(300000), () => setTimeout(() => {}, 400))`;
  const record = await next([process.execPath, '-e', prints]);
  assert.ok(record.durationMs >= 400, String(record.durationMs));
});

it('hears a stop as fast as without reading', async t => {
  const dir = await tempDirectory('vsp-stop-');
  const next = await runner(t, checkCommand, dir.path);
  t.after(() => dir[Symbol.asyncDispose]());
  const name = `✖ a${' (1ms) # '.repeat(300)}\u2028${'\n'.repeat(1370)}x (1ms)\n`;
  const prints = `process.stdout.write(${JSON.stringify(name)}.repeat(16)); setInterval(() => {}, 1000)`;
  const begun = Date.now();
  const running = next([process.execPath, '-e', prints]);
  await writeFile(join(dir.path, 'stop'), '');
  const record = await running;
  assert.equal(record.reason, 'cancelled');
  assert.ok(Date.now() - begun < 8000, 'it took 16 seconds');
});

it('reads for a second in all checks of a job', async t => {
  const next = await runner(t);
  const early = await next(printsRed, { seenMs: 10 });
  assert.equal(early.seen?.failed, 3);
  const late = await next(printsRed, { seenMs: 1000 });
  assert.equal(late.seen, undefined);
  assert.equal(late.code, 1);
});

it('in the wrapper, what was seen gives way to every report', async t => {
  const next = await runner(t);
  const alone = await next(printsXml, { reader: 'junit' });
  const first = { ...reported(), command: '' };
  const [plain] = withoutSeen([full()]);
  // Without what was seen, the report of the third check just fits.
  first.command = 'x'.repeat(
    950_000 - sizeOf([plain, first, alone]) - String(9999).length
  );
  for (const run of [plain, full()]) {
    const runs = [run, { ...first }];
    const last = await next(printsXml, { runs, reader: 'junit' });
    assert.ok(last.compact);
    assert.equal(last.oversize, undefined);
    assert.ok(runs.every(earlier => earlier.seen === undefined));
    assert.ok(runs[1].compact);
  }
  // Two bytes less room, and the report gives way in both cases.
  first.command += 'x'.repeat(20);
  for (const run of [plain, full()]) {
    const runs = [run, { ...first }];
    const last = await next(printsXml, { runs, reader: 'junit' });
    assert.equal(last.compact, undefined);
    assert.equal(last.oversize, true);
  }
  // A check that only has something to tell takes nothing from the others.
  first.command = 'x'.repeat(
    950_000 - sizeOf([first]) + first.command.length - 400
  );
  const runs = [{ ...first }];
  const told = await next(printsRed, { runs });
  assert.equal(told.seen, undefined);
  assert.equal(told.oversize, undefined);
  assert.ok(runs[0].compact);
});

it('in the status file, what was seen gives way to every report', () => {
  /** @type {JobStatus} */
  const status = jobStatusSchema.parse({
    exitCode: 0,
    signal: null,
    reason: 'exit',
    error: null,
    isError: false,
    sessionId: null,
    resultText: '',
    usage: [],
    startedAt: 1,
    finishedAt: 2,
  });
  const room = 1024 * 1024 - 32 * 1024;
  /** @param {CheckRun[]} checkRuns @param {number} spare - Bytes left without what was seen
   * @returns {CheckRun[]|undefined} */
  const signed = (checkRuns, spare) => {
    const base = { ...status, checkRuns: withoutSeen(checkRuns) };
    const resultText = 'x'.repeat(room - sizeOf(base) - spare);
    return signStatus({ ...base, resultText, checkRuns }, 'made-up-key')
      .checkRuns;
  };
  const runs = [full(), reported(), full(2)];
  assert.deepEqual(signed(runs, 0), withoutSeen(runs));
  assert.deepEqual(signed(runs, sizeOf(runs)), runs);
  const cut = signed(runs, -1);
  assert.deepEqual(cut, signed(withoutSeen(runs), -1));
  assert.deepEqual(
    cut?.map(run => run.oversize),
    [undefined, true, undefined]
  );
  // Nothing here decides, so there is only this to leave out.
  assert.deepEqual(signed([full()], 0), withoutSeen([full()]));
});

it('is in no list that decides, and costs no list its reports', () => {
  const [stored] = seenRunsSchema.parse([full()]);
  assert.deepEqual(stored, full());
  assert.equal(evidenceOf(stored), undefined);
  assert.deepEqual(checkRunsSchema.parse([full()]), withoutSeen([full()]));
  assert.equal(
    checkNote([{ ...full(), decision: 'ignore it' }]).includes('✖'),
    false
  );

  // What the node of the change gets of the target.
  const launched = launchSpecSchema.shape.targetRuns.parse([full()]);
  assert.deepEqual(launched, withoutSeen([full()]));

  // A primary without the field takes the rest.
  const { checkRuns: _, ...others } = failBody.shape;
  const older = z.strictObject({
    ...others,
    checkRuns: checkRunsSchema.optional(),
  });
  const lease = { jobId: 'j', leaseToken: 't' };
  const failed = { ...lease, error: 'red', checkRuns: [full()] };
  assert.deepEqual(older.parse(failed).checkRuns, withoutSeen([full()]));
  assert.deepEqual(failBody.parse(failed).checkRuns, [full()]);
  assert.ok(
    completeBody.safeParse({ ...lease, metadata: { checkRuns: [full()] } })
      .success
  );
});

it('is dropped alone if it is wrong, too much, or beside a report', () => {
  const { seen } = full();
  assert.ok(seen);
  const { compact } = reported();
  const [test] = seen.tests;
  /** @param {object} change
   * @returns {unknown} */
  const wrong = change => ({ ...seen, ...change });
  for (const bad of [
    'long',
    null,
    {},
    wrong({ format: 'later' }),
    wrong({ failed: 19 }),
    wrong({ failed: 1.5 }),
    wrong({ failed: 2 ** 31 }),
    wrong({ flaky: 2 ** 31 }),
    wrong({ ran: Number.MAX_SAFE_INTEGER }),
    wrong({ tests: [...seen.tests, { ...test, id: 'f'.repeat(64) }] }),
    wrong({ tests: [test, test] }),
    wrong({ tests: [{ ...test, name: 'x'.repeat(301) }] }),
    wrong({ tests: [{ ...test, name: '' }] }),
    wrong({ tests: [{ ...test, file: 'x'.repeat(401) }] }),
    wrong({ tests: [{ ...test, id: 'a' }] }),
    wrong({ tests: [{ ...test, durationMs: -1 }] }),
    wrong({ tests: [{ ...test, durationMs: 2 ** 40 }] }),
  ]) {
    assert.deepEqual(
      seenRunsSchema.parse([{ ...full(), seen: bad }]),
      withoutSeen([full()])
    );
  }
  const passed = { ...seen, failed: 0, tests: [] };
  for (const run of [
    { ...full(), code: 0 },
    { ...full(), code: 2 },
    { ...full(), reason: 'timeout' },
    { ...full(), oversize: true },
    { ...full(), seen: passed },
    { ...reported(), seen: passed },
    {
      ...full(),
      code: 0,
      tests: [{ id: 'a'.repeat(64), file: 'a', name: 'a', status: 'passed' }],
      seen: passed,
    },
  ]) {
    const [kept] = seenRunsSchema.parse([run]);
    assert.equal(kept.seen, undefined);
  }
  assert.deepEqual(
    seenRunsSchema.parse([{ ...reported(), seen }])[0].compact,
    compact
  );
});
