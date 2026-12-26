import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { renderAgentUnits } from '#cli/systemd.mjs';
import { limitsSchema } from '#config/sections/system.mjs';
import { readCgroupStats } from '#core/cgroup-stats.mjs';
import {
  createExecutorHarness,
  createSourceRepo,
  waitForState,
} from '#test/executor.mjs';

import { delegated, installedLimits, protectsWrappers } from '../controls.mjs';
import { launchWrapper } from '../launcher.mjs';
import { memoryBytes, unitLimits } from '../limits.mjs';
import {
  attemptGroup,
  causedExit,
  namesVictim,
  resourceFailure,
} from '../resource-events.mjs';

/**
 * @param {string} message - A single kernel journal entry
 * @returns {string}
 */
const journal = message => JSON.stringify({ MESSAGE: message });

describe('job limits', () => {
  it('reads the installed isolated ceiling and CPU quota', () => {
    const actual = installedLimits(
      'MemoryMax=6442450944\nTasksMax=1024\nCPUQuotaPerSecUSec=750ms'
    );
    assert.equal(actual.cpuQuota, '75%');
    assert.equal(actual.memoryMax, memoryBytes('6G'));
  });
  it(
    'tells an agent unit of an earlier release from a current one',
    { skip: process.platform === 'win32' && 'systemd is not on Windows' },
    async t => {
      const bin = await mkdtemp(join(tmpdir(), 'vespiary-bin-'));
      const { PATH } = process.env;
      t.after(async () => {
        process.env.PATH = PATH;
        await rm(bin, { recursive: true, force: true });
      });
      process.env.PATH = `${bin}:${PATH}`;
      const command = '/opt/vespiary/bin/vespiary.mjs exec-wrapper --socket';
      const option = '--disable-sigusr1';
      for (const [argv, environment, expected] of /** @type {const} */ ([
        [`node ${option} ${command}`, 'NODE_ENV=production', true],
        [`node ${command}`, `NODE_OPTIONS=${option}`, true],
        [`node ${command}`, 'NODE_ENV=production', false],
        ['', '', null],
      ])) {
        const start = argv && `{ path=/usr/bin/node ; argv[]=${argv} ; }`;
        const shown = `ExecStart=${start}\nEnvironment=${environment}`;
        await writeFile(
          join(bin, 'systemctl'),
          `#!/bin/sh\necho '${shown}'\n`,
          {
            mode: 0o700,
          }
        );
        const actual = await protectsWrappers();
        assert.equal(actual, expected, argv);
      }
    }
  );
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
    assert.equal(memoryBytes(limits.memoryMax ?? '0M'), 512 * 2 ** 20);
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
      port: 7700,
      poolMax: '35G',
      limits,
    });
    assert.match(
      units['vespiary-agents.slice'],
      /MemoryMax=35G\n\n\[Install\]\nWantedBy=multi-user.target/
    );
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
      slice: 'vespiary-agents.slice',
      memoryHigh: 1.5 * 2 ** 30,
      properties: unitLimits(
        limitsSchema.parse({ memoryMax: '6G', cpuQuota: '75%' })
      ),
      argv: ['wrapper'],
      cwd: dir,
      logFile: join(dir, 'log'),
      launcher: 'systemd',
      env: { PATH: dir, ARGS: argv },
      limits: limitsSchema.parse({ memoryMax: '6G', cpuQuota: '75%' }),
    });
    const args = await readFile(argv, 'utf8');
    assert.match(
      args,
      /--property=MemoryMax=6G\n--property=TasksMax=2048\n--property=CPUQuota=75%/
    );
    assert.match(
      args,
      /--slice=vespiary-agents.slice\n--property=MemoryHigh=1610612736/
    );
    assert.ok(args.endsWith('--\nwrapper\n'));
  });

  it('admits an estimated job even when its configured ceiling exceeds the pool', async () => {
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

  it('attributes counters only to a separate wrapper unit', async () => {
    const outer = '/sys/fs/cgroup/vespiary-agent@1.service';
    const inner = '/sys/fs/cgroup/vespiary-agent@2.service';
    const groups = new Map([
      [1, outer],
      [2, outer],
      [3, inner],
    ]);
    /** @param {number} pid - Process in the simulated hierarchy
     * @returns {Promise<string|null>} Its unit */
    const lookup = async pid => groups.get(pid) ?? null;
    const shared = await attemptGroup(2, 1, lookup);
    const separate = await attemptGroup(3, 1, lookup);
    const missing = await attemptGroup(4, 1, lookup);
    assert.equal(shared, null);
    assert.equal(separate, inner);
    assert.equal(missing, null);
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
