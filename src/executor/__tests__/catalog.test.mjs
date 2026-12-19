import assert from 'node:assert/strict';
import { hash } from 'node:crypto';
import { mkdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { it } from 'node:test';

import { changeCatalog, payload } from '#services/catalog.mjs';
import { createTestServices } from '#test/services.mjs';

import { configure, deliver, collectCalls } from '../catalog.mjs';

for (const provider of ['claude', 'codex', 'grok', 'copilot', 'opencode']) {
  it(`configures a private ${provider} tool bridge`, () => {
    /** @type {import('#providers/types.d.ts').Invocation} */
    const run = {
      command: provider,
      args: [],
      env: {},
      files: [],
      parser: provider,
      stdin: 'ignore',
    };
    const home = '/job/private';
    configure(run, { provider, v1: false }, home, {
      manual: { command: 'node', args: ['bridge.mjs'] },
    });
    assert.ok(Object.values(run.env).includes(home));
    if (provider === 'opencode') {
      assert.deepEqual(
        JSON.parse(run.env.OPENCODE_CONFIG_CONTENT).mcp.servers.manual.command,
        ['node', 'bridge.mjs']
      );
    } else if (provider === 'copilot') {
      assert.match(run.args[0], /^--additional-mcp-config=.*manual/);
    } else {
      assert.ok(run.files[0].path.startsWith(`${home}/`));
      assert.match(
        run.files[0].content,
        provider === 'claude' ? /mcpServers.*manual/ : /\[mcp_servers.manual\]/
      );
    }
  });
}

it('materializes a reviewed folder read-only only in selected private homes', async t => {
  await using fixture = await createTestServices();
  const { services, paths } = fixture;
  const skill = {
    name: 'notes',
    description: 'Notebook',
    version: 'release',
    publisher: 'example',
    tags: [],
    files: { 'SKILL.md': '# Notebook', 'data/notes.txt': 'reviewed' },
    checksum: '',
  };
  skill.checksum = hash('sha256', payload(skill));
  t.mock.method(globalThis, 'fetch', async () => Response.json([skill]));
  await changeCatalog(services, {
    action: 'hub',
    hub: { name: 'example', url: 'https://example.org/index.json' },
  });
  await changeCatalog(services, { action: 'refresh', name: 'example' });
  await changeCatalog(services, {
    action: 'install',
    hub: 'example',
    name: skill.name,
    checksum: skill.checksum,
    global: true,
    projects: { disabled: false },
  });
  const id = 'j_notes';
  const item = /** @type {any} */ ({
    id,
    state: { job: { id, provider: 'codex', projectId: 'disabled' } },
  });
  const runtime = /** @type {any} */ ({
    ctx: { services },
    paths,
    isolated: true,
  });
  const run = /** @type {any} */ ({ env: {}, files: [] });
  await mkdir(paths.job(id).dir, { recursive: true });
  await deliver(runtime, item, run, undefined);
  assert.equal(run.env.CODEX_HOME, undefined);
  item.state.job.projectId = 'enabled';
  runtime.isolated = false;
  await deliver(runtime, item, run, undefined);
  assert.equal(run.env.CODEX_HOME, undefined);
  runtime.isolated = true;
  await deliver(runtime, item, run, undefined);
  const file = join(run.env.CODEX_HOME, 'skills', 'notes', 'data', 'notes.txt');
  const text = await readFile(file, 'utf8');
  const info = await stat(file);
  assert.equal(text, 'reviewed');
  assert.equal(info.mode & 0o333, 0);
  await collectCalls(runtime, item);
  await assert.rejects(stat(file), { code: 'ENOENT' });
});
