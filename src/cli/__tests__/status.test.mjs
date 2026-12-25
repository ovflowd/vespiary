import assert from 'node:assert/strict';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { ownBuild } from '#core/build.mjs';

import { cli } from './fixtures/cli.mjs';
import { d, env, json, ok } from './fixtures/command-daemon.mjs';

it('uses parsed JSON flags to format command errors', async () => {
  const text = await cli(['accounts', 'login', 'acc_123', '--url', '--json']);
  assert.match(text.stderr, /^error: .*not a URL/);
  const jsonResult = await cli([
    'accounts',
    'login',
    'acc_123',
    '--url',
    'invalid',
    '--json',
  ]);
  assert.equal(JSON.parse(jsonResult.stderr).error.code, 'E_INVALID');
});

it('keeps JSON errors for parse failures and handed-off commands', async () => {
  const parsing = await cli(['init', '--json', '--account', 'gemini=env:X']);
  assert.equal(JSON.parse(parsing.stderr).error.code, 'E_INVALID');
  const handedOff = await cli([
    'integrations',
    'add',
    'claude',
    '--url',
    'invalid',
    '--json',
  ]);
  assert.equal(JSON.parse(handedOff.stderr).error.code, 'E_INVALID');
});

describe('status and version', () => {
  it('prints status as JSON and as text', async () => {
    const status = await json(['status']);
    assert.equal(typeof status.node.id, 'string');
    const text = await ok(['status']);
    assert.match(text.stdout, /node/);
  });

  it('prints the version', async () => {
    const version = await json(['version']);
    assert.equal(version.node, process.versions.node);
    const build = await ownBuild();
    assert.equal(version.build, build);
    for (const args of [['--version'], ['version']]) {
      const plain = await ok(args);
      assert.equal(plain.stdout.trim(), version.version);
    }
  });

  it('reports an unreachable daemon clearly', async () => {
    const result = await cli(['status'], {
      env: { VESPIARY_SOCKET: join(d.home, 'nope.sock') },
    });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /cannot reach the Vespiary daemon/);
    const asJson = await cli(['status', '--json'], {
      env: { VESPIARY_SOCKET: join(d.home, 'nope.sock') },
    });
    assert.equal(JSON.parse(asJson.stderr).error.code, 'E_UNAVAILABLE');
  });

  it('talks to a remote daemon with --url and a token', async () => {
    const created = await json([
      'tokens',
      'create',
      '--role',
      'observer',
      '--label',
      'remote-cli',
    ]);
    const remote = await cli(['status', '--json', '--url', d.url], {
      env: { VESPIARY_TOKEN: created.token },
    });
    assert.equal(remote.code, 0, remote.stderr);
    const local = await json(['status']);
    assert.equal(remote.json().node.id, local.node.id);
    const literal = await cli([
      'status',
      '--json',
      '--url',
      d.url,
      '--token',
      created.token,
    ]);
    assert.equal(literal.code, 0, literal.stderr);
    assert.match(literal.stderr, /--token was given on the command line/);
    const denied = await cli(
      ['config', 'set', 'swarm.maxConcurrentJobs', '9', '--url', d.url],
      {
        env: { VESPIARY_TOKEN: created.token },
      }
    );
    assert.equal(denied.code, 1);
  });
});

describe('errors', () => {
  it("reports unknown commands and bad options with commander's exit codes", async () => {
    const unknown = await cli(['frobnicate'], { env });
    assert.equal(unknown.code, 1);
    assert.match(unknown.stderr, /unknown command/);
    const badInt = await cli(['queue', 'ls', '--limit', 'many'], { env });
    assert.notEqual(badInt.code, 0);
    const help = await cli(['queue', '--help'], { env });
    assert.equal(help.code, 0);
    assert.match(help.stdout, /Usage: vespiary queue/);
  });

  it('prints each validation problem once', async () => {
    const result = await cli(['usage', '--since', 'yesterday'], { env });
    assert.equal(result.code, 1);
    assert.equal(
      result.stderr.split('since must be').length - 1,
      1,
      result.stderr
    );
  });

  it('prints errors as JSON with --json', async () => {
    const result = await cli(['projects', 'show', 'missing', '--json'], {
      env,
    });
    assert.equal(result.code, 1);
    const body = JSON.parse(result.stderr);
    assert.equal(body.error.code, 'E_NOT_FOUND');
  });
});
