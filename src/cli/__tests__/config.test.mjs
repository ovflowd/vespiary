import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { startTestDaemon } from '#test/daemon.mjs';
import { waitUntil } from '#test/wait.mjs';

import { cli } from './fixtures/cli.mjs';
import { d, env, fails, json, telegram } from './fixtures/command-daemon.mjs';
import * as commands from './fixtures/command-daemon.mjs';

/** @import { CliResult } from './fixtures/cli.mjs' */
/** @import { TestDaemon } from '#test/types.d.ts' */

const { ok, setting } = commands;

it('says what a change of an orchestrator saved, and what needs a restart', async t => {
  // Grok stands in for Claude Code during an outage.
  const status = {
    id: 'main',
    provider: 'grok',
    model: null,
    configured: { provider: 'claude', model: 'opus' },
    failover: { from: 'claude', since: 0, reason: 'it is signed out' },
  };
  const server = createServer((_request, response) => {
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify(status));
  });
  t.after(() => server.close());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  /**
   * @param {string[]} args - What `orchestrators set main` gets
   * @returns {Promise<CliResult>}
   */
  const set = args =>
    cli([
      'orchestrators',
      'set',
      'main',
      ...args,
      '--url',
      `http://127.0.0.1:${address.port}`,
    ]);

  for (const [args, said] of /** @type {const} */ ([
    [['--fallbacks', 'none'], 'main: fallbacks off'],
    [['--fallbacks', 'auto'], 'main: fallbacks in the usual order'],
    [['--fallbacks', 'grok,codex'], 'main: fallbacks grok, then codex'],
    [['--mode', 'headless'], 'main: claude:opus; restart it to apply'],
    [
      ['claude:opus', '--fallbacks', 'none'],
      'main: claude:opus, fallbacks off; restart it to apply',
    ],
  ])) {
    const { code, stdout, stderr } = await set([...args]);
    assert.equal(code, 0, stderr);
    assert.ok(stdout.trimEnd().endsWith(`orchestrator ${said}`), stdout);
  }

  for (const value of ['grok:grok-4', 'gemini', 'AUTO']) {
    const { code, stderr } = await set(['--fallbacks', value]);
    assert.notEqual(code, 0);
    assert.ok(stderr.includes(`${value} is not a provider`), stderr);
    assert.match(stderr, /"none", "auto" or provider ids/);
  }
});

/**
 * Adds a file remote and a project on it.
 * @param {TestDaemon} daemon
 */
async function addFileProject(daemon) {
  await daemon.services.fileRemotes.create({
    name: 'box',
    kind: 'sftp',
    host: 'files.example',
    user: 'deploy',
    password: 'p',
  });
  await daemon.services.projects.create({
    name: 'from-box',
    sourceKind: 'sftp',
    remote: 'box',
    source: 'www',
  });
}

describe('config', () => {
  it('sets typed values and reads them back', async () => {
    const entry = await json(['config', 'set', 'swarm.maxConcurrentJobs', '6']);
    assert.equal(entry.value, 6);
    const value = await json(['config', 'get', 'swarm.maxConcurrentJobs']);
    assert.deepEqual(value, {
      path: 'swarm.maxConcurrentJobs',
      value: 6,
      version: entry.version,
    });
    await ok(['config', 'set', 'orchestrator.enabled', 'off']);
    const enabled = await setting('orchestrator.enabled');
    assert.equal(enabled, false);
    const section = await setting('swarm');
    assert.equal(section.maxConcurrentJobs, 6);
    const all = await json(['config', 'get']);
    assert.ok('swarm' in all.sections && 'messaging' in all.sections);
    const text = await ok(['config', 'get', 'swarm']);
    assert.match(text.stdout, /maxConcurrentJobs: 6/);
  });

  it('rejects values the schema refuses', async () => {
    const notNumber = await fails([
      'config',
      'set',
      'swarm.maxConcurrentJobs',
      'many',
    ]);
    assert.match(notNumber, /expected/);
    const unknownSection = await fails(['config', 'get', 'nope.value']);
    assert.match(unknownSection, /nope/);
    const unknownKey = await fails(['config', 'set', 'swarm.maxJobs', '3']);
    assert.match(unknownKey, /maxJobs/);
    const enumValue = await fails([
      'config',
      'set',
      'orchestrator.mode',
      'screen',
    ]);
    assert.match(enumValue, /expected one of/);
  });

  it('refuses to open an editor without a terminal', async () => {
    const message = await fails(['config', 'edit', 'instance']);
    assert.match(message, /needs a terminal/);
  });

  it('adds to and removes from lists', async () => {
    await ok([
      'config',
      'add',
      'dashboard.origins',
      'https://hive.example.com',
      'https://hive2.example.com',
    ]);
    const added = await setting('dashboard.origins');
    assert.deepEqual(added, [
      'https://hive.example.com',
      'https://hive2.example.com',
    ]);
    await ok([
      'config',
      'add',
      'dashboard.origins',
      'https://hive.example.com',
    ]);
    await ok([
      'config',
      'remove',
      'dashboard.origins',
      'https://hive2.example.com',
    ]);
    const removed = await setting('dashboard.origins');
    assert.deepEqual(removed, ['https://hive.example.com']);
  });

  it('unsets a value back to its default and resets a section', async () => {
    await ok(['config', 'unset', 'swarm.maxConcurrentJobs']);
    const reset = await setting('swarm.maxConcurrentJobs');
    assert.equal(reset, 3);
    await ok(['config', 'set', 'swarm.maxConcurrentJobs', '5']);
    const needsYes = await fails(['config', 'reset', 'swarm']);
    assert.match(needsYes, /--yes/);
    await ok(['config', 'reset', 'swarm', '--yes']);
    const restored = await setting('swarm.maxConcurrentJobs');
    assert.equal(restored, reset);
  });

  it('stores secret fields encrypted, never echoing them', async () => {
    const set = await ok([
      'config',
      'set',
      'messaging.voice.openai.apiKey',
      'env:OPENAI_KEY',
      '--json',
    ]);
    assert.doesNotMatch(set.stdout, /sk-test-openai-123/);
    const stored = await setting('messaging.voice.openai.apiKey');
    assert.match(String(stored), /^secret:/);
    const literal = await ok([
      'config',
      'set',
      'messaging.voice.openai.apiKey',
      'sk-literal-value',
    ]);
    assert.match(literal.stderr, /given on the command line/);
    const piped = await ok(
      ['config', 'set', 'messaging.voice.openai.apiKey', '-'],
      { stdin: 'sk-from-stdin\n' }
    );
    assert.doesNotMatch(piped.stdout, /sk-from-stdin/);
    await ok(['config', 'set', 'messaging.voice.openai.apiKey', 'null']);
    const cleared = await setting('messaging.voice.openai.apiKey');
    assert.equal(cleared, null);
  });

  it('stores --string values verbatim and reads @file values', async () => {
    const file = join(d.home, 'prompt-extra.md');
    await writeFile(file, 'Always run the tests.\n');
    await ok(['config', 'set', 'orchestrator.promptAppend', `@${file}`]);
    const fromFile = await setting('orchestrator.promptAppend');
    assert.equal(fromFile, 'Always run the tests.');
    await ok([
      'config',
      'set',
      'orchestrator.promptAppend',
      '@literal',
      '--string',
    ]);
    const verbatim = await setting('orchestrator.promptAppend');
    assert.equal(verbatim, '@literal');
    await ok(['orchestrator', 'prompt', '--clear']);
    const viaCommand = await json(['orchestrator', 'prompt']);
    assert.equal(viaCommand.promptAppend, '');
  });

  it('prints the JSON schema', async () => {
    const schema = await json(['config', 'schema', 'swarm']);
    assert.ok(schema.properties.maxConcurrentJobs);
    const all = await json(['config', 'schema']);
    assert.ok(all.sections.messaging);
  });

  it('exports a seed without plaintext secrets and imports it idempotently', async () => {
    await ok([
      'config',
      'set',
      'messaging.voice.openai.apiKey',
      'env:OPENAI_KEY',
    ]);
    await ok([
      'projects',
      'add',
      'exported',
      '--git',
      'https://example.com/exported.git',
    ]);
    const out = join(d.home, 'seed.yaml');
    await ok(['config', 'export', '-o', out]);
    const text = await readFile(out, 'utf8');
    const mode = await stat(out);
    assert.equal(mode.mode & 0o777, 0o600);
    assert.doesNotMatch(text, /sk-test-openai-123/);
    assert.match(text, /env:VESPIARY_/);
    assert.match(text, /exported/);
    const exported = await json(['config', 'export', '--with-secret-refs']);
    assert.match(JSON.stringify(exported), /secret:/);

    const seedFile = join(d.home, 'import.yaml');
    await writeFile(
      seedFile,
      [
        'settings:',
        '  swarm:',
        '    maxConcurrentJobs: 7',
        'projects:',
        '  - name: imported',
        '    sourceKind: git',
        '    source: https://example.com/imported.git',
        'people:',
        '  - name: Importer',
        '    roles: [approver]',
        '',
      ].join('\n')
    );
    const first = await json(['config', 'import', seedFile]);
    assert.deepEqual(first.projects, ['imported']);
    assert.deepEqual(first.people, ['Importer']);
    const second = await json(['config', 'import', seedFile]);
    assert.deepEqual(second.projects, []);
    assert.deepEqual(second.people, []);
    const projects = await json(['projects', 'ls']);
    assert.equal(
      projects.projects.filter((/** @type {any} */ p) => p.name === 'imported')
        .length,
      1
    );
  });
});

describe('config export to another instance', () => {
  it('leaves out file projects, but keeps the people limited to them', async t => {
    const from = await startTestDaemon();
    t.after(() => from.stop());
    const to = await startTestDaemon();
    t.after(() => to.stop());
    await addFileProject(from);
    await from.services.people.create({
      name: 'Client',
      permissions: { projects: ['from-box'], actions: ['ask'] },
    });
    const file = join(from.home, 'seed.yaml');
    const written = await ok(['config', 'export', '-o', file], {
      env: { VESPIARY_SOCKET: from.socket },
    });
    assert.match(
      written.stderr,
      /file remote left out: from-box\. .*before you import/
    );
    const text = await readFile(file, 'utf8');
    assert.match(text, /^projects: \[\]$/m);

    await addFileProject(to);
    const report = await json(['config', 'import', file], {
      env: { VESPIARY_SOCKET: to.socket },
    });
    assert.deepEqual(report.people, ['Client']);
    const people = await to.services.people.list();
    const client = people.find(person => person.name === 'Client');
    assert.deepEqual(client?.permissions?.projects, ['from-box']);
  });
});

describe('swarm and orchestrator settings', () => {
  it('changes swarm settings with dedicated commands', async () => {
    await ok([
      'swarm',
      'fallbacks',
      'set',
      'codex:gpt-5.5',
      'grok',
      'ollama:qwen3:8b',
    ]);
    await ok(['swarm', 'use', 'codex:gpt-5.5']);
    await ok(['swarm', 'max-jobs', '4']);
    await ok(['swarm', 'stall', '0']);
    await ok(['config', 'set', 'swarm.review.paused', 'on']);
    await ok(['swarm', 'review', 'on']);
    await ok(['swarm', 'review', 'rounds', '2']);
    const { value: swarm } = await json(['swarm', 'show']);
    assert.equal(swarm.provider, 'codex');
    assert.deepEqual(swarm.fallbacks, [
      'codex:gpt-5.5',
      'grok',
      'ollama:qwen3:8b',
    ]);
    await ok(['swarm', 'fallbacks', 'set']);
    assert.equal(swarm.model, 'gpt-5.5');
    assert.equal(swarm.maxConcurrentJobs, 4);
    assert.equal(swarm.stallTimeoutMin, 0);
    assert.deepEqual(swarm.review, {
      paused: false,
      enabled: true,
      provider: null,
      autoExtend: true,
      autoExtendRounds: 3,
      maxTotalRounds: 12,
      maxRounds: 2,
      convergence: 'converge',
      softLimit: 4,
      autoShipWhenTriaged: false,
      autoCleanUp: true,
    });
    const badProvider = await fails(['swarm', 'use', 'gemini']);
    assert.match(badProvider, /unknown provider/);
  });

  it("changes the orchestrator's provider and reports missing runtime routes", async () => {
    await ok([
      'orchestrator',
      'use',
      'claude:opus',
      '--mode',
      'headless',
      '--effort',
      'max',
    ]);
    const settings = await setting('orchestrator');
    assert.equal(settings.provider, 'claude');
    assert.equal(settings.model, 'opus');
    assert.equal(settings.effort, 'max');
    assert.equal(settings.mode, 'headless');
    /**
     * @param {string} value - What --fallbacks takes
     * @returns {Promise<any>}
     */
    const fallbacks = async value => {
      await ok(['orchestrator', 'use', 'claude', '--fallbacks', value]);
      const saved = await setting('orchestrator');
      return saved.fallbacks;
    };
    const listed = await fallbacks('grok, codex');
    assert.deepEqual(listed, ['grok', 'codex']);
    const off = await fallbacks('none');
    assert.deepEqual(off, []);
    const usual = await fallbacks('auto');
    assert.deepEqual(usual, ['claude', 'grok', 'codex']);
    const unknown = await fails([
      'orchestrator',
      'use',
      'claude',
      '--fallbacks',
      'grok,gemini',
    ]);
    assert.match(unknown, /gemini is not a provider/);
    await ok(['orchestrator', 'disable']);
    const disabled = await setting('orchestrator.enabled');
    assert.equal(disabled, false);
    const status = await fails(['orchestrator', 'status']);
    assert.match(status, /not supported by this daemon/);
  });
});

describe('messaging', () => {
  it('adds, configures and removes a channel without exposing its token', async () => {
    const missingToken = await fails([
      'messaging',
      'add',
      '--accept-terms',
      'telegram',
    ]);
    assert.match(missingToken, /--bot-token/);
    const added = await ok([
      'messaging',
      'add',
      '--accept-terms',
      'telegram',
      '--bot-token',
      'env:TG_TOKEN',
      '--group',
      '-1001234567890',
      '--disabled',
      '--json',
    ]);
    assert.doesNotMatch(added.stdout, /telegram-token/);
    const channel = added.json();
    assert.equal(channel.id, 'telegram');
    assert.match(channel.secrets.botToken, /^secret:/);
    await ok(['messaging', 'set', 'telegram', 'label', 'Team chat']);
    await ok(['messaging', 'set', 'telegram', 'progress', 'off']);
    await ok([
      'messaging',
      'set',
      'telegram',
      'groupMessages',
      'approvals,alerts',
    ]);
    await ok(['messaging', 'use-group', 'telegram', '-1009876543210']);
    const stored = await setting('messaging.channels.telegram');
    assert.equal(stored.label, 'Team chat');
    assert.equal(stored.progress, false);
    assert.equal(stored.group, '-1009876543210');
    const shown = await json(['messaging', 'show', 'telegram']);
    assert.equal(shown.id, 'telegram');
    assert.deepEqual(shown.groupMessages, ['approvals', 'alerts']);
    await ok(['messaging', 'set', 'telegram', 'groupMessages', 'none']);
    const cleared = await setting('messaging.channels.telegram.groupMessages');
    assert.deepEqual(cleared, []);
    const status = await json(['messaging', 'status', 'telegram']);
    assert.equal(status.status, 'disabled');
    const list = await json(['messaging', 'ls']);
    assert.equal(list.channels.length, 2);
    const person = await ok([
      'people',
      'add',
      'Tess',
      '--role',
      'member',
      '--identity',
      'telegram:42',
      '--identity',
      'discord:4242',
    ]);
    assert.doesNotMatch(person.stderr, /telegram/);
    assert.match(person.stderr, /no discord channel is set up/);
    await ok(['people', 'rm', 'Tess', '--yes']);
    const badGroup = await fails([
      'messaging',
      'use-group',
      'telegram',
      'not-a-chat',
    ]);
    assert.match(badGroup, /group/);
    await ok(['messaging', 'progress', 'attention']);
    await ok([
      'config',
      'set',
      'messaging.notifications.channels.telegram.dm.finished',
      '45m',
    ]);
    const cadence = await setting(
      'messaging.notifications.channels.telegram.dm.finished'
    );
    assert.equal(cadence, '45m');
    const reminderMinutes = 'messaging.notifications.reminderMinutes';
    await ok(['config', 'set', reminderMinutes, '60']);
    const enabled = await setting(reminderMinutes);
    assert.equal(enabled, 60);
    await ok(['config', 'set', reminderMinutes, '0']);
    const disabled = await setting(reminderMinutes);
    assert.equal(disabled, 0);
    await ok(['messaging', 'progress', 'verbose', '--brief', 'off']);
    await ok(['messaging', 'approvals', '--timeout', '15m', '--in-dm', 'on']);
    const kinds = ['messaging', 'approvals', '--in-dm-kinds'];
    await ok([...kinds, 'commands, tools']);
    const limited = await setting('messaging.approvals.inDmKinds');
    assert.deepEqual(limited, ['commands', 'tools']);
    await ok([...kinds, 'all']);
    const lifted = await setting('messaging');
    assert.equal(lifted.approvals.inDmKinds, undefined);
    await ok([
      'messaging',
      'voice',
      'openai',
      '--api-key',
      'env:OPENAI_KEY',
      '--model',
      'whisper-1',
    ]);
    const messaging = await setting('messaging');
    assert.equal(messaging.progress.level, 'verbose');
    assert.equal(messaging.progress.dailyBrief, null);
    assert.equal(messaging.approvals.timeoutSec, 900);
    assert.equal(messaging.approvals.inDm, true);
    assert.equal(messaging.voice.transcriber, 'openai');
    assert.match(messaging.voice.openai.apiKey, /^secret:/);
    const baseUrl = 'https://stt.example/v1';
    const voice = ['messaging', 'voice', 'openai', '--base-url', baseUrl];
    const sameKey = await fails(voice);
    assert.match(sameKey, /enter its API key again .*--api-key -/);
    await ok([...voice, '--api-key', '-'], { stdin: 'sk-stt\n' });
    const moved = await setting('messaging.voice.openai.baseUrl');
    assert.equal(moved, baseUrl);
    const clear = 'vespiary config set messaging.voice.openai.apiKey null';
    assert.ok(sameKey.includes(clear), sameKey);
    await ok(clear.split(' ').slice(1));
    const keyless = 'http://stt.lan/v1';
    await ok([...voice.slice(0, -1), keyless]);
    const local = await setting('messaging.voice.openai');
    assert.equal(local.baseUrl, keyless);
    assert.equal(local.apiKey, null);

    const apiRoot = 'https://bots.example';
    const setRoot = ['messaging', 'set', 'telegram', 'option.apiRoot', apiRoot];
    const sameToken = await fails(setRoot);
    assert.match(
      sameToken,
      /enter its botToken again .*vespiary config edit messaging/
    );
    const editor = join(d.home, 'editor.mjs');
    await writeFile(
      editor,
      `import { readFileSync, writeFileSync } from 'node:fs';
const file = process.argv[2];
const text = readFileSync(file, 'utf8')
  .replace(/botToken: secret:\\S+/, 'botToken: 123:new')
  .replace('options: {}', 'options: { apiRoot: "${apiRoot}" }');
writeFileSync(file, text);
`
    );
    const edited = await cli(['config', 'edit', 'messaging'], {
      env: { ...env, EDITOR: `${process.execPath} ${editor}` },
      cwd: d.home,
      interactive: true,
    });
    assert.equal(edited.code, 0, edited.stderr);
    const root = await setting('messaging.channels.telegram.options.apiRoot');
    assert.equal(root, apiRoot);

    const exported = await json(['config', 'export', '--with-secret-refs']);
    const { messaging: saved } = exported.settings;
    const file = join(d.home, 'messaging.yaml');
    await writeFile(file, JSON.stringify({ settings: { messaging: saved } }));
    await ok(['config', 'import', file, '--force', '--accept-terms']);
    const imported = await setting('messaging');
    assert.deepEqual(imported, saved, 'its own references import again');
    await ok(['messaging', 'rm', 'telegram', '--yes']);
    const remaining = await json(['messaging', 'ls']);
    assert.equal(remaining.channels.length, 1);
    assert.equal(remaining.channels[0].platform, 'web');
  });

  it('says what a channel needs first, as the daemon words it', async () => {
    await ok([
      'messaging',
      'add',
      '--accept-terms',
      'telegram',
      '--id',
      'broken',
      '--bot-token',
      'env:TG_TOKEN',
    ]);
    await waitUntil(
      async () => {
        const status = await json(['messaging', 'status', 'broken']);
        return status.status === 'error';
      },
      { what: 'the broken channel to report an error' }
    );
    for (const command of ['groups', 'members']) {
      const result = await cli(['messaging', command, 'broken'], {
        env,
        cwd: d.home,
      });
      assert.equal(result.code, 1, `messaging ${command}\n${result.stdout}`);
      assert.match(
        result.stderr,
        /messaging channel broken is in error \(getMe: 404 Not Found\): reconnect it once that is fixed \(`vespiary messaging connect broken`\)/
      );
      assert.doesNotMatch(
        `${result.stdout}${result.stderr}`,
        /add the bot|no members visible/
      );
    }
    telegram?.memory.setStatus('connected');
    const groups = await ok(['messaging', 'groups', 'broken']);
    assert.match(
      `${groups.stdout}${groups.stderr}`,
      /no groups visible: add the bot to a group first/
    );
    const off = await ok([
      'messaging',
      'add',
      '--accept-terms',
      'whatsapp',
      '--id',
      'later',
      '--disabled',
    ]);
    assert.match(off.stdout, /next: vespiary messaging enable later/);
    await ok(['messaging', 'rm', 'later', '--yes']);
    const pair = await fails(['messaging', 'pair', 'broken']);
    assert.match(pair, /telegram channels connect with a token/);
    const test = await fails(['messaging', 'test', 'broken']);
    assert.match(test, /broken has no group yet: pick one first/);
    await ok(['messaging', 'disconnect', 'broken']);
    const down = await fails(['messaging', 'members', 'broken']);
    assert.match(
      down,
      /broken is disconnected: connect it first \(`vespiary messaging connect broken`\)/
    );
    await ok(['messaging', 'rm', 'broken', '--yes']);
  });

  it('pairs, shows and unlinks a WhatsApp number only while that applies', async () => {
    await ok([
      'messaging',
      'add',
      '--accept-terms',
      'whatsapp',
      '--id',
      'phone',
    ]);
    await waitUntil(
      async () => {
        const status = await json(['messaging', 'status', 'phone']);
        return status.status === 'connected';
      },
      { what: 'the WhatsApp channel to connect' }
    );
    const qr = await ok(['messaging', 'qr', 'phone']);
    assert.match(`${qr.stdout}${qr.stderr}`, /phone is paired and connected/);
    const pair = await fails(['messaging', 'pair', 'phone']);
    assert.match(
      pair,
      /phone is already paired: to link another phone, unlink it first \(`vespiary messaging logout phone`\)/
    );
    await ok(['messaging', 'logout', 'phone']);
    const again = await fails(['messaging', 'logout', 'phone']);
    assert.match(again, /phone is not paired: there is nothing to unlink/);
    const groups = await fails(['messaging', 'groups', 'phone']);
    assert.match(
      groups,
      /phone is not paired: pair it first \(`vespiary messaging pair phone`\)/
    );
    const idle = await ok(['messaging', 'qr', 'phone']);
    assert.match(
      `${idle.stdout}${idle.stderr}`,
      /no pairing in progress \(status needs_pairing\)/
    );
    await ok(['messaging', 'rm', 'phone', '--yes']);
  });
});
