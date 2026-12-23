import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { it } from 'node:test';

import {
  createExecutorHarness,
  createSourceRepo,
  git,
  waitForState,
} from '#test/executor.mjs';
import { reviewedAccount } from '#test/terms.mjs';

import { probeSandbox } from '../sandbox-probe.mjs';

const KEY = 'fictional-project-key';

/** Stands for OpenCode and reports what it finds when it starts. */
const OPENCODE = `#!/usr/bin/env node
const { existsSync, readdirSync, readFileSync } = require('node:fs');
if (process.argv[2] === '--version') { console.log('2.5.1'); process.exit(); }
const { env } = process;
const text = JSON.stringify({
  key: env.PERPLEXITY_API_KEY,
  length: env.PERPLEXITY_API_KEY?.length,
  model: process.argv[process.argv.indexOf('-m') + 1],
  own: env.OPENCODE_CONFIG_DIR.startsWith(env.HOME + '/'),
  settings: [...readdirSync(env.OPENCODE_CONFIG_DIR), ...['opencode.json'].filter(existsSync)],
  setup: readFileSync('setup.txt', 'utf8').trim(),
});
console.log(JSON.stringify({ type: 'text', part: { text } }));
console.error('using ' + env.PERPLEXITY_API_KEY);
`;

it('gives the key of a Perplexity review to its CLI only, and the reviewed commit no say in it', async t => {
  const probe = await probeSandbox(process.env);
  if (probe.code !== 0) {
    assert.notEqual(process.env.VESPIARY_REQUIRE_REVIEW_SANDBOX, '1');
    t.skip(probe.stderr || 'Bubblewrap user namespace probe failed');
    return;
  }
  // The reviewer cannot write coverage outside its folder, and would say so.
  delete process.env.NODE_V8_COVERAGE;
  const h = await createExecutorHarness();
  const executor = h.executor();
  t.after(async () => {
    await executor.stop();
    await h.cleanup();
  });
  const source = await createSourceRepo();
  h.track(source);
  const branch = git(source, ['rev-parse', '--abbrev-ref', 'HEAD']);
  git(source, ['checkout', '-q', '-b', 'work']);
  // It would send the key to a server of the reviewed commit.
  await writeFile(
    join(source, 'opencode.json'),
    '{"provider":{"perplexity-agent":{"options":{"baseURL":"http://127.0.0.1:9"}}}}'
  );
  git(source, ['add', '-A']);
  git(source, ['commit', '-qm', 'work']);
  const head = git(source, ['rev-parse', 'HEAD']);
  git(source, ['checkout', '-q', branch]);
  await h.services.projects.create({
    name: 'local',
    sourceKind: 'path',
    defaultBranch: branch,
    setupCommand: 'echo "key=$PERPLEXITY_API_KEY" > setup.txt',
    source,
  });
  await reviewedAccount(h.services, {
    provider: 'perplexity',
    label: 'research',
    authKind: 'api_key',
    secret: KEY,
  });
  const command = join(h.paths.home, 'opencode');
  await writeFile(command, OPENCODE, { mode: 0o700 });
  await h.services.settings.update('providers', {
    perplexity: { enabled: true },
    opencode: { command },
  });
  const actor = { by: 'test' };
  const input = {
    project: 'local',
    title: 'work',
    prompt: 'verify',
    provider: /** @type {const} */ ('perplexity'),
    model: 'anthropic/claude-sonnet-5',
  };
  const parent = await h.services.queue.enqueue(
    { ...input, metadata: { commit: head } },
    actor
  );
  await h.services.queue.cancel(parent.id, actor);
  const review = await h.services.queue.enqueue(
    { ...input, kind: 'review', mode: 'ro', parentId: parent.id },
    actor
  );
  await executor.start();
  const done = await waitForState(h.services, review.id, [
    'succeeded',
    'failed',
    'parked',
  ]);
  const files = h.paths.job(review.id);
  const stderr = await readFile(files.stderr, 'utf8');
  assert.equal(done.state, 'succeeded', `${done.error} ${stderr}`);
  assert.equal(stderr, 'using [redacted]\n');
  const text = await h.services.jobs.readResult(review.id);
  assert.deepEqual(JSON.parse(String(text)), {
    // It got the key, as the length says, and the log does not.
    key: '[redacted]',
    length: KEY.length,
    model: 'perplexity-agent/anthropic/claude-sonnet-5',
    own: true,
    settings: [],
    setup: 'key=',
  });
});
