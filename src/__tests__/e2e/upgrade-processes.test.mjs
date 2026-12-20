import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { once } from 'node:events';
import {
  mkdir,
  mkdtempDisposable,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';

import { createPaths } from '#core/paths.mjs';
import { STOP_FILE } from '#executor/constants.mjs';
import { listProcesses, parseProcStat } from '#executor/proc.mjs';
import { waitUntil } from '#test/wait.mjs';

import {
  killOwnedGroups,
  ownedProcesses,
  trackJobProcesses,
} from './upgrade-processes.mjs';

/** @import { ProcStat } from '#executor/types.d.ts' */

/**
 * Builds a process from just the identity and relationships used in teardown.
 * @param {number} pid - PID in the proc mount's namespace
 * @param {Partial<ProcStat>} [fields] - Snapshot fields to override
 * @returns {ProcStat}
 */
function proc(pid, fields) {
  return {
    pid,
    ppid: 2,
    pgrp: pid,
    startTime: 123,
    state: 'S',
    utime: 0,
    stime: 0,
    threads: 1,
    rssPages: 0,
    ...fields,
  };
}

/**
 * Builds the proc stat fields parsed just before sending a signal.
 * @param {ProcStat} p - A process in the current snapshot
 */
function statLine(p) {
  const fields = Array(22).fill(0);
  [fields[0], fields[1], fields[2], fields[19]] = [
    p.state,
    p.ppid,
    p.pgrp,
    p.startTime,
  ];
  return `${p.pid} (fixture) ${fields.join(' ')}`;
}

it('upgrade cleanup tracks only launched process identities', async t => {
  const wrapper = proc(401);
  const agent = proc(402, { ppid: wrapper.pid });
  const unrelated = [
    {
      name: 'watcher searching for the wrapper command',
      command: 'watch pgrep -f exec-wrapper --job one --home /test/home',
      process: proc(501),
    },
    {
      name: 'tail following the fixture source and a job log',
      command: 'tail -f /test/executor-agent.mjs /test/home/jobs/one/output',
      process: proc(502),
    },
    {
      name: 'recycled wrapper PID and group',
      command: 'sleep 100',
      process: proc(wrapper.pid, { startTime: wrapper.startTime + 1 }),
    },
  ];
  for (const { name, command, process } of unrelated) {
    await t.test(name, () => {
      const known = new Map([[wrapper.pid, wrapper.startTime]]);
      assert.deepEqual(
        ownedProcesses([wrapper, agent], known)
          .map(p => p.pid)
          .toSorted((a, b) => a - b),
        [wrapper.pid, agent.pid]
      );
      const orphan = { ...agent, ppid: 1 };
      const unrelatedProcess = { ...process, command };
      const live = ownedProcesses([orphan, unrelatedProcess], known);
      assert.deepEqual(live, [orphan]);
    });
  }
});

it('upgrade cleanup signals groups in the runner PID namespace', async t => {
  const child = proc(403, { ppid: 1, pgrp: 401 });
  const cases = [
    {
      name: 'sandbox child inner ID is zero',
      ids: '401 0',
      level: 0,
      group: 401,
    },
    {
      name: 'runner is between mount and sandbox',
      ids: '401 52 3',
      level: 1,
      group: 52,
    },
    { name: 'group is invisible in runner namespace', ids: '401 0', level: 1 },
    { name: 'namespace level is missing', ids: '401', level: 1 },
    {
      name: 'process was replaced before signaling',
      ids: '401 52',
      level: 1,
      startTime: 124,
    },
  ];
  for (const {
    name,
    ids,
    level,
    group,
    startTime = child.startTime,
  } of cases) {
    await t.test(name, () => {
      const files = new Map([
        [`${child.pid}/status`, `NSpgid:\t${ids}\n`],
        [`${child.pid}/stat`, statLine({ ...child, startTime })],
      ]);
      /** @type {Array<[number | null | undefined, NodeJS.Signals]>} */
      const signals = [];
      killOwnedGroups(
        [child],
        level,
        path => files.get(path) ?? '',
        (pid, signal) => {
          signals.push([pid, signal]);
          return true;
        }
      );
      assert.deepEqual(
        signals,
        group === undefined ? [] : [[group, 'SIGKILL']]
      );
    });
  }
});

it(
  'upgrade cleanup waits for agents orphaned before the first scan',
  {
    skip: process.platform !== 'linux',
  },
  async suite => {
    for (const cooperative of [true, false]) {
      await suite.test(
        cooperative ? 'stop request' : 'forced shutdown',
        async t => {
          await using home = await mkdtempDisposable(
            join(tmpdir(), 'up-proc-')
          );
          const { dir } = createPaths(home.path).job('one');
          await mkdir(dir, { recursive: true });
          const marker = join(dir, 'agent-stat');
          const keepAlive = join(dir, 'keep-alive');
          await writeFile(keepAlive, '');
          const script = join(home.path, 'wrapper.mjs');
          const agentScript = `
            const { existsSync, readFileSync } = require('node:fs');
            const [keepAlive, stopFile, cooperative] = process.argv.slice(1);
            process.stdout.write(readFileSync('/proc/self/stat'));
        const timer = setInterval(() => {
          if (!existsSync(keepAlive) || (cooperative === 'true' && existsSync(stopFile))) {
            clearInterval(timer);
          }
        }, 20);
      `;
          await writeFile(
            script,
            `import { spawn } from 'node:child_process';
            import { writeFileSync } from 'node:fs';
            const agent = spawn(process.execPath, ${JSON.stringify([
              '-e',
              agentScript,
              keepAlive,
              join(dir, STOP_FILE),
              String(cooperative),
            ])}, { detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
            agent.stdout.once('data', stat => writeFileSync(${JSON.stringify(marker)}, stat));`
          );
          const tracked = trackJobProcesses(t, home.path);
          const wrapper = childProcess.spawn(
            process.execPath,
            [script, 'exec-wrapper', '--job', 'one', '--home', home.path],
            { detached: true, stdio: 'ignore' }
          );
          const exited = once(wrapper, 'exit');
          /** @type {{ agent: ProcStat | null }} */
          const observed = { agent: null };
          const liveAgent = async () => {
            const { agent } = observed;
            const processes = await listProcesses();
            return processes.find(
              p =>
                p.pid === agent?.pid &&
                p.startTime === agent.startTime &&
                p.state !== 'Z' &&
                p.state !== 'X'
            );
          };
          try {
            await waitUntil(async () => {
              const recorded = await readFile(marker, 'utf8').catch(() => '');
              observed.agent = parseProcStat(recorded);
              return observed.agent;
            });
            assert.ok(wrapper.kill('SIGKILL'));
            await exited;
            const orphan = await liveAgent();
            assert.ok(orphan && orphan.ppid !== observed.agent?.ppid);

            await tracked.stop();
            const remaining = await liveAgent();
            assert.equal(remaining, undefined);
          } finally {
            wrapper.kill('SIGKILL');
            await exited;
            await rm(keepAlive);
            await waitUntil(async () => {
              const remaining = await liveAgent();
              return !remaining;
            });
          }
        }
      );
    }
  }
);
