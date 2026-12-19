import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { renderAgentUnits } from '#cli/systemd.mjs';
import { limitsSchema } from '#config/sections/system.mjs';
import {
  createExecutorHarness,
  createSourceRepo,
  waitForState,
} from '#test/executor.mjs';

import { delegated, installedLimits, isolatedBudget } from '../controls.mjs';
import { launchWrapper } from '../launcher.mjs';
import { memoryBytes, memorySlots, unitLimits } from '../limits.mjs';
import { readCgroupStats } from '../proc.mjs';
import {
  causedExit,
  namesVictim,
  resourceFailure,
} from '../resource-events.mjs';

/** @param {string} message - A single kernel journal entry */
const journal = message => JSON.stringify({ MESSAGE: message });

describe('job limits', () => {
  it('reserves the installed isolated ceiling until reinstall', () => {
    const actual = installedLimits(
      'MemoryMax=6442450944\nTasksMax=1024\nCPUQuotaPerSecUSec=750ms'
    );
    assert.equal(actual.cpuQuota, '75%');
    assert.equal(
      isolatedBudget(limitsSchema.parse({ memoryMax: '2G' }), actual),
      memoryBytes('6G')
    );
  });
  it('omits unsupported controllers on partial and legacy hierarchies', () => {
    const limits = limitsSchema.parse({ cpuQuota: '50%' });
    assert.deepEqual(delegated(limits, 'pids'), ['TasksMax=2048']);
    assert.deepEqual(delegated(limits, ''), []);
  });
  it('requires a kernel victim record naming the wrapper in its unit', () => {
    const record =
      'oom-kill:constraint=CONSTRAINT_MEMCG,task_memcg=/job,task=node,pid=123,uid=1000';
    assert.equal(namesVictim(journal(record), '/job', 123), true);
    assert.equal(namesVictim(journal(record), '/job', 12), false);
    assert.equal(namesVictim(journal(record), '/other', 123), false);
    assert.equal(causedExit('ran out of memory', null, ''), false);
    assert.equal(causedExit('ran out of memory', null, '', true), true);
    assert.equal(causedExit('ran out of tasks', null, '', true), false);
  });
  it('reads the victim pid after a comma-containing task name', () => {
    const record =
      'oom-kill:constraint=CONSTRAINT_MEMCG,task_memcg=/job,task=x,pid=123,pid=456,uid=1000';
    assert.equal(namesVictim(journal(record), '/job', 123), false);
    assert.equal(namesVictim(journal(record), '/job', 456), true);
    assert.equal(
      namesVictim(journal(record.split(',pid=456')[0] ?? ''), '/job', 123),
      false
    );
  });
  it('does not split a kernel record at a newline in the task name', () => {
    const record = journal(
      'oom-kill:constraint=CONSTRAINT_MEMCG,task_memcg=/job,task=x,pid=1,uid=0\n,pid=456,uid=1000'
    );
    assert.equal(namesVictim(record, '/job', 1), false);
    assert.equal(namesVictim(`{}\n${record}\n`, '/job', 456), true);
  });
  it('keeps recovered refusals and auxiliary OOM kills as context', () => {
    const status = {
      signal: null,
      exitCode: 1,
      error: 'provider rate limited',
    };
    assert.equal(
      causedExit(
        'ran out of tasks',
        status,
        'fork: Resource temporarily unavailable\nrate limited'
      ),
      false
    );
    assert.equal(causedExit('ran out of memory', status, ''), false);
    assert.equal(
      causedExit('ran out of memory', { ...status, signal: 'SIGKILL' }, ''),
      true
    );
    assert.equal(
      causedExit(
        'ran out of tasks',
        { ...status, error: 'spawn agent EAGAIN' },
        ''
      ),
      true
    );
  });
  it('renders the same validated directives for socket and transient units', () => {
    const limits = limitsSchema.parse({
      memoryMax: '512M',
      tasksMax: 100,
      cpuQuota: '150%',
    });
    assert.equal(memoryBytes(limits.memoryMax), 512 * 2 ** 20);
    assert.deepEqual(unitLimits(limits), [
      'MemoryMax=512M',
      'TasksMax=100',
      'CPUQuota=150%',
      'OOMPolicy=continue',
    ]);
    const units = renderAgentUnits({
      home: '/srv/jobs',
      user: 'daemon',
      userHome: '/home/daemon',
      group: 'daemon',
      limits,
    });
    assert.ok(
      units['vespiary-agent@.service']?.includes(unitLimits(limits).join('\n'))
    );
    assert.ok(!unitLimits().some(line => line.startsWith('CPUQuota')));
    for (const invalid of [
      { memoryMax: '0G' },
      { tasksMax: 0 },
      { cpuQuota: '1%\nUser=root' },
    ]) {
      assert.equal(limitsSchema.safeParse(invalid).success, false);
    }
  });
  it('passes each ceiling to systemd-run before the wrapper command', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'transient-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const argv = join(dir, 'args');
    await writeFile(
      join(dir, 'systemd-run'),
      '#!/bin/sh\nprintf "%s\\n" "$@" > "$ARGS"\n',
      { mode: 0o700 }
    );
    await launchWrapper({
      jobId: 'sample',
      properties: unitLimits(limitsSchema.parse({ cpuQuota: '75%' })),
      argv: ['wrapper'],
      cwd: dir,
      logFile: join(dir, 'log'),
      launcher: 'systemd',
      env: { PATH: dir, ARGS: argv },
      limits: limitsSchema.parse({ cpuQuota: '75%' }),
    });
    const args = await readFile(argv, 'utf8');
    assert.match(
      args,
      /--property=MemoryMax=6G\n--property=TasksMax=2048\n--property=CPUQuota=75%/
    );
    assert.ok(args.endsWith('--\nwrapper\n'));
  });

  it('holds back the reserve and budgets for leases that have yet to use their memory', () => {
    const budget = memoryBytes('6G');
    const total = memoryBytes('40G');
    const small = { total: memoryBytes('4G'), available: memoryBytes('4G') };
    assert.equal(memorySlots(small, budget, 0, true), 1);
    assert.equal(memorySlots(small, budget, 0, false), 0);
    assert.equal(
      memorySlots({ total, available: 2 * budget - 1 }, budget, 0),
      0
    );
    assert.equal(memorySlots({ total, available: 2 * budget }, budget, 0), 1);
    assert.equal(
      memorySlots({ total, available: 3 * budget }, budget, budget),
      1
    );
  });
  it('admits one job even when the configured budget exceeds the host', async () => {
    await using h = await createExecutorHarness();
    const source = await createSourceRepo();
    h.track(source);
    await h.services.projects.create({
      name: 'demo',
      sourceKind: 'path',
      source,
    });
    await h.services.settings.update('executor', {
      limits: { memoryMax: '999999G' },
    });
    const job = await h.services.queue.enqueue(
      { project: 'demo', title: 'Wait', prompt: 'x', provider: 'claude' },
      { by: 'test' }
    );
    const executor = h.executor();
    try {
      await executor.start();
      const done = await waitForState(h.services, job.id, ['succeeded']);
      assert.equal(done.attempts, 0);
    } finally {
      await executor.stop();
    }
  });

  it('samples current usage alongside the ceilings installed on the unit', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'cgroup-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    await writeFile(join(dir, 'cpu.stat'), 'usage_usec 56');
    await writeFile(join(dir, 'pids.current'), '12');
    await writeFile(join(dir, 'pids.max'), '512');
    await writeFile(join(dir, 'memory.current'), '1024');
    await writeFile(join(dir, 'memory.max'), '2097152');
    const stats = await readCgroupStats('/', dir);
    assert.deepEqual(stats, {
      tasks: 12,
      tasksMax: 512,
      memoryBytes: 1024,
      memoryMax: 2097152,
      cpuUsec: 56,
    });
  });

  it('distinguishes OOM kills and denied forks from reclaim pressure', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'limits-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    await writeFile(join(dir, 'memory.max'), String(memoryBytes('6G')));
    await writeFile(join(dir, 'memory.events'), 'max 3\noom 1\noom_kill 0\n');
    const pressure = await resourceFailure(dir);
    assert.equal(pressure, null);
    await writeFile(join(dir, 'pids.events'), 'max 1\n');
    await writeFile(join(dir, 'pids.max'), '2048\n');
    const pids = await resourceFailure(dir);
    assert.equal(pids, 'ran out of tasks (limit 2048)');
    await writeFile(join(dir, 'memory.events'), 'oom_kill 1\n');
    const oom = await resourceFailure(dir);
    assert.equal(
      oom,
      'ran out of memory (limit 6 GiB), ran out of tasks (limit 2048)'
    );
  });
});
