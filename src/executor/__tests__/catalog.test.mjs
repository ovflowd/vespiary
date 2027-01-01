/** @import {Invocation} from '#providers/types.d.ts' */
/** @import {Server} from '#services/catalog/hub-index.mjs' */
import assert from 'node:assert/strict';
import { hash } from 'node:crypto';
import { mkdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { it } from 'node:test';

import { authorize } from '#mcp/tool-decision.mjs';
import {
  changeCatalog,
  payload,
  readCatalog,
} from '#services/catalog/index.mjs';
import { MAX_OPEN_ASKS } from '#services/constants.mjs';
import { createProject, createTestServices } from '#test/services.mjs';
import { waitUntil } from '#test/wait.mjs';

import { configure, deliver, collectCalls } from '../catalog.mjs';
import { listenForTools, toolGate } from '../tool-policy.mjs';

for (const provider of ['claude', 'codex', 'grok', 'copilot', 'opencode']) {
  it(`configures a private ${provider} tool bridge`, () => {
    /** @type {Invocation} */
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
    hub: {
      trustUnsigned: true,
      name: 'example',
      url: 'https://example.org/index.json',
    },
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
  const [approval] = await services.approvals.pending();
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
  await deliver(runtime, item, run, undefined);
  assert.equal(run.env.CODEX_HOME, undefined);
  await services.approvals.decide(approval.id, {
    approve: true,
    by: 'owner',
    roles: ['owner'],
    via: 'socket',
  });
  const catalog = await readCatalog(services);
  assert.ok(catalog);
  const broken = {
    ...skill,
    name: 'broken',
    status: 'verified',
    files: {
      'SKILL.md': 'partial',
      data: 'file',
      'data/notes.txt': 'conflict',
    },
  };
  catalog.skills.broken = {
    skill: broken,
    hub: 'example',
    global: true,
    projects: {},
  };
  await services.kv.set('agent-catalog', 'catalog', catalog);
  runtime.isolated = false;
  await deliver(runtime, item, run, undefined);
  assert.equal(run.env.CODEX_HOME, undefined);
  runtime.isolated = true;
  await deliver(runtime, item, run, undefined);
  const file = join(run.env.CODEX_HOME, 'skills', 'notes', 'data', 'notes.txt');
  const snapshot = await services.kv.get('catalog-jobs', id);
  assert.deepEqual(snapshot.skills, [
    { name: skill.name, version: skill.version },
  ]);
  assert.match(snapshot.warnings[0], /^skill broken unavailable: /);
  await assert.rejects(stat(join(run.env.CODEX_HOME, 'skills', 'broken')), {
    code: 'ENOENT',
  });
  const text = await readFile(file, 'utf8');
  const info = await stat(file);
  assert.equal(text, 'reviewed');
  assert.equal(info.mode & 0o333, 0);
  await collectCalls(runtime, item);
  await assert.rejects(stat(file), { code: 'ENOENT' });
});

it('enforces tool overrides and asks the owner once per job or per call', async () => {
  await using fixture = await createTestServices();
  const { services } = fixture;
  await createProject(services);
  const job = await services.queue.enqueue(
    { project: 'demo', title: 'test', prompt: 'test' },
    { by: 'test' }
  );
  const server = /** @type {Server} */ ({
    name: 'docs',
    publisher: 'example',
    version: '1',
    description: 'docs',
    tags: [],
    transport: 'http',
    url: 'https://example.org',
    global: true,
    projects: {},
    jobs: {},
    tools: [
      { name: 'read', description: 'Read', policy: 'allow' },
      { name: 'write', description: 'Write', policy: 'once' },
      { name: 'exec', description: 'Execute', policy: 'deny' },
      { name: 'send', description: 'Send' },
    ],
  });
  const gate = toolGate(services, job.id, [{ server, revision: 'v1' }]);
  /**
   * @param {string} name - Tool
   * @returns {Promise<boolean>}
   */
  const call = name => gate({ server: 'docs', name, arguments: { x: 1 } });
  for (const name of ['read', 'exec', 'unknown']) {
    const allowed = await call(name);
    assert.equal(allowed, name === 'read');
  }
  for (const name of ['write', 'send', 'send']) {
    const pending = call(name);
    await waitUntil(async () => {
      const rows = await services.approvals.pending();
      return rows.length;
    });
    const [approval] = await services.approvals.pending();
    assert.deepEqual(approval.detail.arguments, { x: 1 });
    assert.equal(
      approval.detail.description,
      name === 'write' ? 'Write' : 'Send'
    );
    await services.approvals.decide(approval.id, {
      approve: name === 'write',
      by: 'human',
      roles: ['owner'],
      via: 'socket',
    });
    const allowed = await pending;
    assert.equal(allowed, name === 'write');
  }
  const cached = await call('write');
  assert.ok(cached);
  const flood = Array.from({ length: MAX_OPEN_ASKS + 1 }, () => call('send'));
  // The first answer is the call that nobody is asked about.
  const refused = await Promise.race(flood);
  assert.equal(refused, false);
  await waitUntil(async () => {
    const rows = await services.approvals.pending();
    return rows.length === MAX_OPEN_ASKS;
  });
  const open = await services.approvals.pending();
  for (const { id } of open) {
    await services.approvals.cancel(id, { by: 'cli' });
  }
  await Promise.all(flood);
  // Their places are free again.
  const next = call('send');
  await waitUntil(async () => {
    const [approval] = await services.approvals.pending();
    return approval && services.approvals.cancel(approval.id, { by: 'cli' });
  });
  await next;
  const inherited = toolGate(services, job.id, [
    { server: { ...server, policy: 'deny' }, revision: 'v2' },
  ]);
  const denied = await inherited({ server: 'docs', name: 'send' });
  assert.equal(denied, false);
});

it('asks again after a yes to a tool whose way does not count', async () => {
  await using fixture = await createTestServices();
  const { services, store } = fixture;
  await createProject(services);
  const job = await services.queue.enqueue(
    { project: 'demo', title: 'test', prompt: 'test' },
    { by: 'test' }
  );
  const server = /** @type {any} */ ({
    name: 'docs',
    tools: [{ name: 'write', description: 'Write', policy: 'once' }],
  });
  const gate = toolGate(services, job.id, [{ server, revision: 'v1' }]);
  /**
   * @param {string | null} answered - How the yes arrived
   * @returns {Promise<boolean>} Whether the call went through
   */
  const call = async answered => {
    const pending = gate({ server: 'docs', name: 'write' });
    await waitUntil(async () => {
      const rows = await services.approvals.pending();
      return rows.length;
    });
    const [approval] = await services.approvals.pending();
    await store.run(
      "UPDATE approvals SET state = 'approved', answered = ? WHERE id = ?",
      [answered, String(approval?.id)]
    );

    return pending;
  };

  const refused = await call('{"how":"mcp"}');
  const allowed = await call(null);

  assert.equal(refused, false);
  assert.equal(allowed, true);
});

it('delivers no unsigned skill or server for a yes whose way does not count', async t => {
  await using fixture = await createTestServices();
  const { services, store } = fixture;
  const skill = {
    name: 'notes',
    description: 'Notebook',
    version: 'release',
    publisher: 'example',
    tags: [],
    files: { 'SKILL.md': '# Notebook' },
    checksum: '',
  };
  skill.checksum = hash('sha256', payload(skill));
  t.mock.method(globalThis, 'fetch', async () => Response.json([skill]));
  await changeCatalog(services, {
    action: 'hub',
    hub: {
      trustUnsigned: true,
      name: 'example',
      url: 'https://example.org/index.json',
    },
  });
  await changeCatalog(services, { action: 'refresh', name: 'example' });
  await changeCatalog(services, {
    action: 'install',
    hub: 'example',
    name: skill.name,
    checksum: skill.checksum,
    global: true,
    projects: {},
  });
  await changeCatalog(services, {
    action: 'save',
    server: {
      name: 'docs',
      publisher: 'example',
      version: '1',
      description: 'docs',
      tags: [],
      transport: 'http',
      url: 'https://example.org',
      global: true,
      projects: {},
      jobs: {},
      tools: [{ name: 'read', description: 'Read' }],
    },
  });
  /**
   * @param {string | null} answered - How each yes arrived
   * @returns {Promise<(boolean | undefined)[]>} Whether the skill and the
   * server are approved
   */
  const approvedWith = async answered => {
    await store.run("UPDATE approvals SET state = 'approved', answered = ?", [
      answered,
    ]);
    const catalog = await readCatalog(services);

    return [catalog?.skills.notes?.approved, catalog?.servers.docs?.approved];
  };

  const refused = await approvedWith('{"how":"mcp"}');
  const old = await approvedWith(null);

  assert.deepEqual(refused, [false, false]);
  assert.deepEqual(old, [true, true]);
});

it('passes the exact tool request over the job socket and fails closed', async () => {
  await using fixture = await createTestServices();
  const root = fixture.paths.home;
  const close = await listenForTools(
    root,
    async request =>
      request.server === 'docs' &&
      request.name === 'read' &&
      request.arguments?.file === 'manual'
  );
  try {
    for (const name of ['read', 'write']) {
      const result = await authorize(root, 'docs', name, { file: 'manual' });
      assert.equal(result, name === 'read');
    }
  } finally {
    await close();
  }
  await assert.rejects(authorize(root, 'docs', 'read', { file: 'manual' }));
});

it('delivers to jobs that OpenCode runs, unless their model has no tools', async () => {
  await using fixture = await createTestServices();
  const { services, paths } = fixture;
  await services.kv.set('agent-catalog', 'catalog', {
    servers: {},
    hubs: {},
    skills: {
      notes: {
        skill: {
          name: 'notes',
          version: '1',
          status: 'verified',
          files: { 'SKILL.md': '# Notes' },
        },
        hub: 'example',
        global: true,
        projects: {},
      },
    },
  });
  const runtime = /** @type {any} */ ({
    ctx: { services },
    paths,
    isolated: true,
  });
  /** @type {[string, string|null, boolean, object?][]} */
  const cases = [
    ['ollama', 'qwen3', true],
    ['mlx', 'some/model', true],
    ['perplexity', 'perplexity-agent/anthropic/claude-sonnet-5', true],
    ['perplexity', 'perplexity/sonar', false],
    ['perplexity', null, false],
    // It reads a stranger's log, whichever agent runs it.
    ['claude', 'haiku', false, { createdBy: 'ci-repair', mode: 'ro' }],
    ['ollama', 'qwen3', false, { createdBy: 'ci-repair', mode: 'ro' }],
  ];
  for (const [index, [provider, model, delivered, more]] of cases.entries()) {
    const id = `j_case_${index}`;
    const job = { id, provider, projectId: 'demo', ...more };
    const item = /** @type {any} */ ({ id, state: { job, model } });
    const run = /** @type {any} */ ({ env: {}, files: [] });
    await mkdir(paths.job(id).dir, { recursive: true });
    await deliver(runtime, item, run, '2.0.0');
    assert.equal(
      Object.keys(run.env).length > 0,
      delivered,
      `${provider} ${model}`
    );
    await collectCalls(runtime, item);
  }
});
