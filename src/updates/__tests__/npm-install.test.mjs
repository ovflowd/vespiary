import assert from 'node:assert/strict';
import { once } from 'node:events';
import {
  mkdir,
  mkdtempDisposable,
  readdir,
  readFile,
  writeFile,
} from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';

import { cli as runCli } from '#cli/__tests__/fixtures/cli.mjs';
import { runCommand } from '#core/process.mjs';
import { shellJoin } from '#core/shell.mjs';
import { planAgentInstall } from '#providers/install-plan.mjs';
import { startTestDaemon } from '#test/daemon.mjs';

import { createUpdatesModule } from '../index.mjs';
import { inspectNode } from '../inspect.mjs';
import {
  CLAUDE_BIN,
  CLAUDE_REAL,
  CODEX_BIN,
  debianHost,
  fakeSystem,
} from './fake-system.mjs';

/** @import { AgentRequest } from '#cli/types.d.ts' */

/**
 * Prime a private npm cache from loopback. npm checks the script allowance
 * differently for a local tarball than for a named registry package.
 *
 * @param {string} cwd - Temporary home and working directory
 * @param {AgentRequest} request - Package to cache
 * @returns {Promise<NodeJS.ProcessEnv>} Offline npm environment
 */
const offlineRegistry = async (cwd, { name, version }) => {
  const pkg = {
    name: name === 'claude' ? '@anthropic-ai/claude-code' : '@openai/codex',
    version,
    bin: { [name]: 'cli.js' },
    scripts: {
      postinstall: 'node -p "process.env.npm_package_version" > version',
    },
  };
  const dir = join(cwd, 'package');
  await mkdir(dir);
  await writeFile(join(dir, 'package.json'), JSON.stringify(pkg));
  await writeFile(
    join(dir, 'cli.js'),
    `#!/usr/bin/env node
process.stdout.write(require('node:fs').readFileSync(__dirname + '/version'));
`
  );
  const env = { HOME: cwd, PATH: process.env.PATH, TMPDIR: cwd };
  const pack = await runCommand('tar', ['-czf', 'cli.tgz', 'package'], {
    cwd,
    env,
  });
  assert.equal(pack.code, 0, pack.stderr);
  const bytes = await readFile(join(cwd, 'cli.tgz'));
  await using server = createServer((request, response) => {
    if (request.url === '/cli.tgz') {
      response.end(bytes);
      return;
    }
    const dist = { tarball: `${registry}/cli.tgz` };
    response.end(
      JSON.stringify({
        name: pkg.name,
        'dist-tags': { latest: pkg.version },
        versions: { [pkg.version]: { ...pkg, dist } },
      })
    );
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const registry = `http://127.0.0.1:${address.port}`;
  const options = {
    ...env,
    npm_config_cache: join(cwd, 'cache'),
    npm_config_registry: registry,
    npm_config_update_notifier: 'false',
  };
  const cache = await runCommand(
    'npm',
    ['cache', 'add', `${pkg.name}@${pkg.version}`],
    {
      cwd,
      env: options,
    }
  );
  assert.equal(cache.code, 0, cache.stderr);
  return { ...options, npm_config_offline: 'true' };
};

it('the manual npm update runs the Claude Code postinstall offline on npm 12', async () => {
  await using temp = await mkdtempDisposable(join(tmpdir(), 'claude-'));
  const cwd = temp.path;
  const env = await offlineRegistry(cwd, { name: 'claude', version: '2.0.0' });
  const prefix = './prefix';
  const deps = fakeSystem({
    ...debianHost(),
    links: { [CLAUDE_BIN]: CLAUDE_REAL.replace('/home/v/.local', prefix) },
  });
  const items = await inspectNode({
    deps,
    providers: {},
    home: cwd,
    latest: {},
    now: 1000,
    force: false,
  });
  const command = items.find(item => item.id === 'agent:claude')?.command;
  assert.ok(command);
  const [binary, ...args] = command.split(' ');
  assert.equal(binary, 'npm');
  assert.deepEqual(args.slice(0, 4), [
    'install',
    '--global',
    '--prefix',
    prefix,
  ]);
  const install = await runCommand(binary, args, { cwd, env });
  assert.equal(install.code, 0, install.stderr);
  const cli = await runCommand(join(prefix, 'bin', 'claude'), ['--version'], {
    cwd,
    env,
  });
  assert.equal(cli.code, 0, cli.stderr);
  assert.equal(cli.stdout.trim(), '2.0.0');
  const [step] = planAgentInstall([{ name: 'claude', version: '2.0.0' }], {
    method: 'npm',
    prefix,
    env,
  });
  assert.equal(command, shellJoin([step.command, ...step.args]));
});

it('updates check and ls print complete manual npm install plans for both agents', async t => {
  const host = debianHost();
  const prefix = '/usr/local';
  const claude = `${prefix}/bin/claude`;
  const deps = fakeSystem({
    ...host,
    bins: { ...host.bins, claude },
    links: {
      ...host.links,
      [claude]: CLAUDE_REAL.replace('/home/v/.local', prefix),
    },
    commands: {
      ...host.commands,
      [`${claude} --version`]: { stdout: '1.9.0' },
      [`${CODEX_BIN} --version`]: { stdout: '0.177.0' },
    },
  });
  await using daemon = await startTestDaemon({
    modules: [createUpdatesModule({ deps, scanIntervalMs: 0 })],
  });
  const options = { env: { VESPIARY_SOCKET: daemon.socket } };
  const check = await runCli(['updates', 'check'], options);
  const list = await runCli(['updates', 'ls'], options);
  assert.equal(check.code, 0, check.stderr);
  assert.equal(list.code, 0, list.stderr);
  /** @type {AgentRequest[]} */
  const requests = [
    { name: 'claude', version: '2.0.0' },
    { name: 'codex', version: '0.178.0' },
  ];
  for (const request of requests) {
    await t.test(request.name, async () => {
      const { name, version } = request;
      const pattern = new RegExp(
        `^agent:${name}\\s.*?sudo env NODE_DISABLE_COMPILE_CACHE=1 (npm .+)$`,
        'm'
      );
      const displayed = check.stdout.match(pattern)?.[1];
      assert.ok(displayed, check.stdout);
      assert.equal(list.stdout.match(pattern)?.[1], displayed);

      await using temp = await mkdtempDisposable(join(tmpdir(), 'updates-'));
      const cwd = temp.path;
      const env = await offlineRegistry(cwd, request);
      await writeFile(
        join(cwd, 'package.json'),
        '{"name":"unrelated","version":"1.0.0"}'
      );
      const [binary, ...args] = displayed.split(' ');
      assert.equal(binary, 'npm');
      assert.deepEqual(args.slice(0, 4), [
        'install',
        '--global',
        '--prefix',
        prefix,
      ]);
      args[3] = join(cwd, 'prefix');
      const installed = await runCommand(binary, args, { cwd, env });
      assert.equal(installed.code, 0, installed.stderr);
      const packages = await readdir(join(args[3], 'lib/node_modules'));
      assert.ok(!packages.includes('unrelated'), displayed);
      const [step] = planAgentInstall([request], {
        method: 'npm',
        prefix,
        env,
      });
      assert.equal(displayed, shellJoin([step.command, ...step.args]));
      const agent = await runCommand(
        join(args[3], 'bin', name),
        ['--version'],
        { cwd, env }
      );
      assert.equal(agent.code, 0, agent.stderr);
      assert.equal(agent.stdout.trim(), version);
    });
  }
});
