#!/usr/bin/env node
// Stand-in for actions/runner's `Runner.Listener run` in tests. It reads its JIT config from
// ACTIONS_RUNNER_INPUT_JITCONFIG (base64 JSON { runnerId, name, api }, as the fake GitHub API mints it), reports
// itself online, then follows a control file the test writes, FAKE_GH_DIR/<name>.json:
//   { "job": { "repo", "workflow", "runId" } }  takes a job: busy on GitHub, a job-started hook file
//   { ..., "finish": true, "exit": n }           finishes it: a job-completed hook file, deregistered, exit n
//   { "exit": n }                                 exits at once with n, without a job
// It records its argv and the names of its ACTIONS_RUNNER_INPUT_* variables in FAKE_GH_DIR/<name>.argv.json.
// SIGTERM cancels a running job, as the real runner does, and leaves FAKE_GH_DIR/<name>.cancelled.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const encoded = String(process.env.ACTIONS_RUNNER_INPUT_JITCONFIG);
const decoded = Buffer.from(encoded, 'base64');

// The real runner decodes with Convert.FromBase64String, which throws on a config that lost its padding or picked up
// stray characters; Buffer.from would quietly accept it.
if (decoded.toString('base64') !== encoded) {
  process.stderr.write(
    'ACTIONS_RUNNER_INPUT_JITCONFIG is not canonical base64\n'
  );
  process.exit(3);
}

const config = JSON.parse(decoded.toString('utf8'));
const dir = String(process.env.FAKE_GH_DIR);
const events = String(process.env.VESPIARY_CI_EVENTS);
const control = join(dir, `${config.name}.json`);
let started = false;

writeFileSync(
  join(dir, `${config.name}.argv.json`),
  JSON.stringify({
    argv: process.argv,
    inputs: Object.keys(process.env).filter(name =>
      name.startsWith('ACTIONS_RUNNER_INPUT_')
    ),
  })
);

/**
 * Tells the fake GitHub API what this runner is doing.
 *
 * @param {string} method - POST to update, DELETE to deregister
 * @param {object} [body] - The new state
 * @returns {Promise<void>}
 */
const report = async (method, body) => {
  const response = await fetch(
    `${config.api}/_fake/runners/${config.runnerId}`,
    {
      method,
      headers: { 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    }
  );

  await response.text();
};

/**
 * Writes a job hook file as the real hook would.
 *
 * @param {string} phase - started or completed
 * @param {any} job - The job
 * @returns {void}
 */
const hook = (phase, job) => {
  writeFileSync(
    join(events, `${Date.now()}${process.hrtime.bigint()}-${phase}.json`),
    JSON.stringify({
      phase,
      at: Math.floor(Date.now() / 1000),
      repo: job.repo ?? '',
      workflow: job.workflow ?? '',
      runId: String(job.runId ?? ''),
      jobId: 'build',
      attempt: '1',
    })
  );
};

/** Cancels a running job, as SIGTERM does to the real runner, and exits. */
const terminate = async () => {
  if (started) {
    writeFileSync(join(dir, `${config.name}.cancelled`), 'cancelled');
  }

  try {
    await report('POST', { status: 'offline', busy: false });
  } finally {
    process.exit(0);
  }
};

process.on('SIGTERM', () => {
  void terminate();
});

await report('POST', { status: 'online', busy: false });

/** Follows the control file. */
const tick = async () => {
  if (!existsSync(control)) {
    return;
  }

  let wanted;

  try {
    wanted = JSON.parse(readFileSync(control, 'utf8'));
  } catch {
    // The test is still writing it: the next tick reads it whole.
    return;
  }

  if (!wanted.job && wanted.exit !== undefined) {
    process.exit(wanted.exit);
  }

  if (wanted.job && !started) {
    started = true;
    await report('POST', { busy: true });
    hook('started', wanted.job);
  }

  if (wanted.finish && started) {
    hook('completed', wanted.job);
    await report('DELETE');
    process.exit(wanted.exit ?? 0);
  }
};

setInterval(() => {
  void tick();
}, 20);
