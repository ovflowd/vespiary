import assert from 'node:assert/strict';
import { chmod, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { it } from 'node:test';

import {
  createExecutorHarness,
  createSourceRepo,
  FAKE_AGENT,
  waitForState,
} from '#test/executor.mjs';
import { reviewedAccount } from '#test/terms.mjs';

const OUT_OF_CREDITS =
  'Error 429: your team has either used all available credits or reached its monthly spending limit.';

it('moves a job from Claude Code to Grok, and on when Grok is out of credits', async t => {
  const h = await createExecutorHarness();
  const executor = h.executor();
  t.after(async () => {
    await executor.stop();
    await h.cleanup();
  });
  const command = join(h.paths.home, 'fake-grok.mjs');
  await writeFile(
    command,
    `#!${process.execPath}
const [flag] = process.argv.slice(2);
if (flag === '--version') console.log('grok 1.0.112');
else if (flag === '--help') console.log('--output-format streaming-json');
else {
  console.log(${JSON.stringify(JSON.stringify({ type: 'error', message: OUT_OF_CREDITS }))});
  process.exitCode = 1;
}
`
  );
  await chmod(command, 0o700);
  await h.services.settings.update('providers', {
    grok: { command },
    codex: { command: FAKE_AGENT },
  });
  await h.services.settings.update('swarm', { fallbacks: ['grok', 'codex'] });
  const ids = /** @type {Record<string, string>} */ ({});
  for (const provider of /** @type {const} */ (['claude', 'grok', 'codex'])) {
    const { id } = await reviewedAccount(h.services, {
      provider,
      label: provider,
      authKind: 'api_key',
      secret: 'test',
    });
    ids[provider] = id;
  }
  const now = h.ctx.clock.now();
  await h.services.accounts.setCooldown(ids.claude, {
    until: now + 3_600_000,
    error: 'usage limit',
  });
  const source = await createSourceRepo();
  h.track(source);
  await h.services.projects.create({
    name: 'demo',
    sourceKind: 'path',
    source,
  });
  const job = await h.services.queue.enqueue(
    { project: 'demo', title: 'Job', prompt: 'x', provider: 'claude' },
    { by: 'test' }
  );
  await executor.start();
  const done = await waitForState(h.services, job.id, ['succeeded', 'failed']);
  assert.equal(done.state, 'succeeded');
  assert.equal(done.provider, 'codex');
  assert.equal(done.attempts, 0, 'a limit spends no attempt');
  assert.match(
    String(done.metadata.fallback?.reason),
    /^Ran on codex because grok/
  );
  const grok = await h.services.accounts.get(ids.grok);
  assert.ok(Number(grok.cooldownUntil) >= now + 3_600_000);
});
