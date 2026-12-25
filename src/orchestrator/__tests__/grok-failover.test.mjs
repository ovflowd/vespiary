import assert from 'node:assert/strict';
import { chmod, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { createGrokAdapter } from '#providers/grok/index.mjs';

import {
  HOUR,
  MIN,
  claude,
  fakes,
  h,
  limit,
  login,
  provider,
  recover,
  running,
  tick,
} from './failover-fixture.mjs';

/** @param {string} end - The last event of its stream */
const installGrok = async end => {
  const command = join(h.paths.home, 'fake-grok.mjs');
  await writeFile(
    command,
    `#!${process.execPath}
const [flag] = process.argv.slice(2);
if (flag === '--version') console.log('grok 1.0.112');
else if (flag === '--help') console.log('--output-format streaming-json');
else {
console.log(JSON.stringify({ type: 'text', data: 'key ' + process.env.XAI_API_KEY }));
console.log(${JSON.stringify(end)});
}
`
  );
  await chmod(command, 0o700);
  await h.services.settings.update('providers', { grok: { command } });
  Object.assign(fakes, { grok: createGrokAdapter() });
};

describe('Grok Build itself', () => {
  it('takes over with its own key, and hands back', async () => {
    await installGrok(
      '{"type":"end","stopReason":"end_turn","sessionId":"g1"}'
    );
    const grok = await login('grok');
    await tick();
    await limit(claude);
    await tick();
    const now = await running();
    assert.equal(now.accountId, grok);
    assert.equal(now.state, 'idle');
    const { text } = await h.orchestrator.pane();
    assert.match(text, /key key of grok/);
    await recover(claude);
    h.clock.advance(6 * MIN);
    await tick();
    const back = await provider();
    assert.equal(back, 'claude');
  });

  it('gives way when it runs out of credits', async () => {
    await installGrok(
      '{"type":"error","message":"429: usage limit reached, try again in 2 hours"}'
    );
    const grok = await login('grok');
    const codex = await login('codex');
    await tick();
    await limit(claude);
    await tick();
    const { cooldownUntil } = await h.services.accounts.get(grok);
    assert.equal(cooldownUntil, h.clock.now() + 2 * HOUR);
    await tick();
    const now = await running();
    assert.equal(now.accountId, codex);
  });
});
