#!/usr/bin/env node
// A job of the agent user that leaves a process running. That process has a
// session of its own, ignores SIGTERM and keeps writing in the checkout.
//   LEAVE_PIDFILE  where the pid of that process goes, once it runs
//   LEAVE_STATUS   "1": write a status.json that says the job succeeded, and
//                  go on running
//   LEAVE_WRAPPER  what to do to the job's wrapper then: a signal, such as
//                  SIGSTOP
// Then it goes on as the shared fake agent.
import { spawn } from 'node:child_process';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const { env } = process;
const detecting = ['--version', 'auth', 'login'].includes(process.argv[2]);

if (!detecting && env.LEAVE_PIDFILE) {
  // HOME is the job's scratch folder.
  const jobDir = dirname(env.HOME ?? '');
  const { pid, attempt } = JSON.parse(
    readFileSync(join(jobDir, 'pid'), 'utf8')
  );
  const left = spawn(
    process.execPath,
    [
      '-e',
      `process.on('SIGTERM', () => {});
       let n = 0;
       setInterval(() => {
         try { require('fs').writeFileSync('left.txt', String(n++)); } catch {}
       }, 20);`,
    ],
    { detached: true, stdio: 'ignore' }
  );
  left.unref();
  await sleep(100);
  if (env.LEAVE_STATUS === '1') {
    const status = {
      attempt,
      exitCode: 0,
      signal: null,
      reason: 'exit',
      error: null,
      isError: false,
      sessionId: null,
      resultText: 'done',
      usage: [],
      startedAt: 0,
      finishedAt: 0,
    };
    writeFileSync(join(jobDir, 'status.new'), JSON.stringify(status));
    renameSync(join(jobDir, 'status.new'), join(jobDir, 'status.json'));
  }
  // At once: a test that waits for the file must never read it empty.
  writeFileSync(`${env.LEAVE_PIDFILE}.new`, String(left.pid));
  renameSync(`${env.LEAVE_PIDFILE}.new`, env.LEAVE_PIDFILE);
  if (env.LEAVE_WRAPPER) {
    process.kill(pid, env.LEAVE_WRAPPER);
  }
}

await import('#test/executor-agent.mjs');
