import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { it } from 'node:test';

import { localItem } from '#services/check-results.mjs';
import { rowsOf, saveResults } from '#services/check-rows.mjs';
import {
  claudeStream,
  cleanupExecutors,
  createExecutorHarness,
  createSourceRepo,
  waitForState,
} from '#test/executor.mjs';

const block = '```vespiary-plan\ne2e: skip 97 No page reads it.\n```';

/** `setup` is a file the job adds that no command of the setup names, and
 * `script` a setup command of its own.
 * @type {{why:string,report?:string,step?:Record<string,unknown>,runs?:number,setup?:string,script?:string,left?:boolean,queue?:boolean}[]} */
const cases = [
  { why: 'the last lines name the check', left: true },
  { why: 'nothing is said', report: 'Done.' },
  { why: 'the block is only quoted', report: `${block}\nThat is the form.` },
  { why: 'the change touches a manifest', setup: 'package.json' },
  {
    why: 'the change touches what it watches',
    setup: 'a.css',
    step: { when: ['*.css'] },
  },
  { why: 'what it watches matches no file', step: { when: ['*.css'] } },
  { why: 'the list keeps it for a person', step: { skipAlone: false } },
  { why: 'there are too few results of it', runs: 3 },
  { why: 'no queue checks the work afterwards', queue: false },
  {
    why: 'the change edits the setup script',
    script: 'echo true > ci-setup.sh && sh ci-setup.sh',
  },
  {
    why: 'the change edits what runs all of the check',
    setup: 'all.sh',
    step: { selects: true, whole: ['/bin/sh', 'all.sh'] },
  },
];

for (const {
  why,
  report = `Done.\n\n${block}`,
  step,
  runs = 12,
  setup,
  script,
  left = false,
  queue = true,
} of cases) {
  it(`${left ? 'leaves a check out of the run of a job' : 'runs every check of a job'} when ${why}`, async t => {
    const h = await createExecutorHarness();
    const source = await createSourceRepo();
    h.track(source);
    const executor = h.executor();
    cleanupExecutors(t, h, executor);
    const ran = join(h.paths.home, 'ran');
    /**
     * @param {string} name - What the command leaves behind
     * @returns {string[]}
     */
    const command = name => ['/bin/sh', '-c', `echo ${name} >> "$0"`, ran];
    const project = await h.services.projects.create(
      {
        name: 'demo',
        sourceKind: 'git',
        source: `file://${source}`,
        defaultBranch: 'main',
        pushBranches: true,
        ...(script && { setupCommand: script }),
        // The last letter is printed, so that the command does not name the file.
        ...(setup && {
          setupCommand: `echo '{}' > ${setup.slice(0, -1)}$(printf ${setup.slice(-1)})`,
        }),
        providerOverrides: {
          mergeQueue: {
            enabled: queue,
            checks: [command('unit'), command('e2e')],
          },
          checkSteps: {
            steps: [
              {
                name: 'e2e',
                command: command('e2e'),
                run: 'when-it-matters',
                skipAlone: true,
                ...step,
              },
            ],
          },
        },
      },
      // As an owner who confirmed it: `skipAlone` takes one.
      { confirmLoosening: async () => {} }
    );
    const check = {
      // Of a check that picks its own tests, the runs of all of it count.
      item: localItem(
        /** @type {{whole?:string[]}|undefined} */ (step)?.whole ??
          command('e2e')
      ),
      kind: /** @type {const} */ ('local'),
      name: 'e2e',
      result: /** @type {const} */ ('passed'),
      durationMs: 300_000,
      failures: null,
      tests: [],
    };
    for (let i = 0; i < runs; i++) {
      await saveResults(
        /** @type {any} */ (h),
        rowsOf(
          {
            project: project.id,
            run: `old${i}`,
            sha: String(i).padStart(40, '0'),
            at: Date.now() - 1000 + i,
            job: null,
            node: '',
            branch: 'main',
            event: '',
            landed: true,
          },
          [check]
        )
      );
    }
    await writeFile(h.linesFile, `${claudeStream(report)}\n`);
    const job = await h.services.queue.enqueue(
      { project: 'demo', provider: 'claude', title: 'Work', prompt: 'edit' },
      { by: 'test' }
    );
    await executor.start();
    const done = await waitForState(h.services, job.id, [
      'succeeded',
      'failed',
      'parked',
    ]);
    assert.equal(done.state, 'succeeded', done.error ?? '');
    const commands = await readFile(ran, 'utf8');
    assert.equal(commands, left ? 'unit\n' : 'unit\ne2e\n');
    assert.deepEqual(done.metadata.checksLeftOut ?? [], left ? ['e2e'] : []);
    assert.equal(done.metadata.gatePassed, true);
    // The author is only told of checks that it may leave out.
    const { prompt } = h.paths.job(job.id);
    const told = await readFile(prompt, 'utf8');
    const offered = step?.skipAlone !== false && runs === 12 && queue;
    assert.equal(told.includes('You may leave out'), offered);
  });
}
