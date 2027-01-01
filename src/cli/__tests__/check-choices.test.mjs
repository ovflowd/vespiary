import assert from 'node:assert/strict';
import { after, before, it } from 'node:test';

import { localItem } from '#services/check-results.mjs';
import { startTestDaemon } from '#test/daemon.mjs';
import { routeModules } from '#test/route-modules.mjs';

import { cli } from './fixtures/cli.mjs';

/** @import { TestDaemon } from '#test/types.d.ts' */

/** @type {TestDaemon} */
let d;

before(async () => {
  d = await startTestDaemon({ modules: routeModules() });
});
after(() => d.stop());

/** @param {string[]} args - Of the command
 * @returns {ReturnType<typeof cli>} Its end, against the test daemon */
const run = args =>
  cli(args, { env: { VESPIARY_SOCKET: d.socket }, cwd: d.home });

/** @param {string[]} args - Of a command that must work
 * @returns {Promise<any>} What it printed */
async function json(args) {
  const result = await run([...args, '--json']);
  assert.equal(result.code, 0, `${args.join(' ')}\n${result.stderr}`);
  return result.json();
}

/** @param {string[]} args - Of a command that must fail
 * @returns {Promise<string>} Why */
async function fails(args) {
  const result = await run(args);
  assert.notEqual(result.code, 0, `${args.join(' ')}\n${result.stdout}`);
  return result.stderr;
}

/** @param {{steps:{run:string}[]}} choices - What the command printed
 * @returns {string[]} When each check runs */
const runs = ({ steps }) => steps.map(step => step.run);

it('chooses what a project checks', async () => {
  await json(['projects', 'add', 'web', '--git', 'git@github.com:org/web.git']);
  await json([
    'merge-queue',
    'settings',
    '--project',
    'web',
    '{"checks":[["npm","run","lint"],["npm","test"]]}',
  ]);
  const checks = ['projects', 'checks', 'web'];

  const first = await json(checks);
  assert.equal(first.choices.mode, 'everything');
  assert.deepEqual(first.checks, []);

  const leaving = await json([...checks, '--leave-out']);
  assert.deepEqual(runs(leaving), ['when-it-matters', 'when-it-matters']);

  const one = await json([...checks, '--set', 'npm test=after-landing']);
  assert.deepEqual(runs(one), ['when-it-matters', 'after-landing']);

  // The command on the server takes the leave back, and cannot give it.
  const taken = await json([...checks, '--without-you', 'npm test=no']);
  assert.equal(taken.steps[1].alone, false);
  const given = await fails([...checks, '--without-you', 'npm test=yes']);
  assert.match(given, /“npm test” be left out of work that lands without a/);
  assert.match(given, /needs your passkey\. Do it on the dashboard/);
  const word = await fails([...checks, '--without-you', 'npm test=maybe']);
  assert.match(word, /say yes or no/);

  const off = await json([...checks, '--everything']);
  assert.equal(off.mode, 'everything');

  const unknown = await fails([...checks, '--set', 'e2e=always']);
  assert.match(unknown, /a check of this project/);
  const both = await fails([...checks, '--everything', '--leave-out']);
  assert.match(both, /Choose one of/);
});

it('says which check is asked about', async () => {
  const project = await d.services.projects.create({
    name: 'asked',
    sourceKind: 'git',
    source: 'git@github.com:org/asked.git',
  });
  const command = ['npm', 'test'];
  await d.services.projects.update(project.id, {
    providerOverrides: {
      mergeQueue: { checks: [command, ['npm', 'run', 'lint']] },
      land: { enabled: true, approvalMode: 'per-entry' },
    },
  });
  const id = localItem(command);
  await d.services.kv.set('checks.asked', project.id, {
    [id]: { ms: 60_000 },
  });
  for (let i = 0; i < 10; i++) {
    const item = { name: 'npm test', items: [id], run: command };
    await d.services.checkHistory.notePlan(project.id, {
      entry: `w${i}`,
      sha: String(i),
      branch: 'main',
      folder: '',
      left: [{ ...item, estimated: true, trial: true, end: 'held' }],
    });
  }
  const shown = await run(['projects', 'checks', 'asked']);
  assert.equal(shown.code, 0, shown.stderr);
  assert.match(shown.stdout + shown.stderr, /npm test passed in all 10/);
});
