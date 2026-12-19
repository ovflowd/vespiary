import assert from 'node:assert/strict';
import { it } from 'node:test';

import { defaultSettings } from '#config/settings.mjs';

import { roleProblem } from '../../roles.mjs';
import { createOllamaAdapter } from '../index.mjs';
import { probeTools } from '../tools.mjs';

/** @param {unknown} message - Model answer */
function server(message) {
  /** @type {typeof fetch} */
  const fetcher = async url =>
    String(url).endsWith('/models')
      ? Response.json({ data: [{ id: 'tiny' }] })
      : Response.json({ choices: [{ message }] });
  return fetcher;
}

it('requires a structured tool call and limits unproven models to research', async () => {
  const valid = await probeTools(
    'http://localhost',
    'tiny',
    server({ tool_calls: [{ function: { name: 'ping', arguments: '{}' } }] })
  );
  assert.equal(valid, null);
  const providers = defaultSettings().providers;
  const settings = providers.ollama;
  settings.model = 'tiny';
  settings.protocol = 'openai';
  settings.command = process.execPath;
  providers.opencode.command = process.execPath;
  const adapter = createOllamaAdapter({ fetch: server({ content: 'ping' }) });
  const detected = await adapter.detect({ settings, allProviders: providers });
  assert.match(
    roleProblem('ollama', { role: 'orchestrator', providers }, detected) ?? '',
    /research only/
  );
  assert.match(
    roleProblem(
      'ollama',
      { role: 'swarm', jobMode: 'rw', providers },
      detected
    ) ?? '',
    /ping/
  );
  assert.equal(
    roleProblem(
      'ollama',
      { role: 'swarm', jobMode: 'ro', providers },
      detected
    ),
    null
  );
  const run = adapter.buildExec({ settings, detected, cwd: '.' });
  const config = JSON.parse(run.env.OPENCODE_CONFIG_CONTENT);
  assert.equal(config.providers.local.settings.baseURL, `${settings.url}/v1`);
  assert.equal(config.model, 'local/tiny');
});
