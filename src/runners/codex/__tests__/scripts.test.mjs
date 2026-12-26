import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { assertAccessible } from '#runners/__tests__/paths.mjs';
import { runRootScript, statAnswers } from '#test/root-script.mjs';

import { codexDoctor } from '../doctor.mjs';
import { codexInstallManifest, codexInstallOptions } from '../install.mjs';
import { codexLayout } from '../manifest.mjs';
import {
  CODEX_CREDENTIALS_DIR,
  renderCodexCredential,
  renderCodexRun,
} from '../scripts.mjs';
import { renderCodexUnit } from '../units.mjs';

/** @import { RootScriptOptions } from '#test/types.d.ts' */

/** @type {string} */
let dir;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'vespiary-codex-scripts-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const TOKEN = 'VESPIARY_MCP_TOKEN=vsp_tok_abc_DEF-123';

/**
 * A Codex install under the test directory, with instance 1's config
 * directory.
 *
 * @returns {Promise<{ manifest: any, config: string }>} The install and
 * the directory the daemon writes
 */
const installHere = async () => {
  // Built directly: the options refuse a root under /tmp, which Codex needs
  // for its helpers only.
  const manifest = codexInstallManifest(
    /** @type {any} */ ({
      instances: 1,
      root: join(dir, 'root'),
      vespiaryHome: join(dir, 'home'),
      daemonPort: 7700,
      firstUid: 62_001,
    })
  );
  const config = codexLayout(manifest).config(1);

  await mkdir(config, { recursive: true });

  return { manifest, config };
};

/**
 * Runs a script as this user (`runRootScript`), with root's output
 * directory under the test directory.
 *
 * @param {string} script - The script
 * @param {string[]} args - Its arguments
 * @param {Omit<RootScriptOptions, 'dir'>}
 * [options] - How the shims behave
 * @returns {ReturnType<typeof runRootScript>} How it ended
 */
const runScript = (script, args, options = {}) =>
  runRootScript(
    script.replaceAll(CODEX_CREDENTIALS_DIR, join(dir, 'run')),
    args,
    { ...options, dir }
  );

describe('codex instance token', () => {
  it("hands systemd the daemon's token line alone, from a file root checked, or nothing without one", async () => {
    const { manifest, config } = await installHere();
    const script = renderCodexCredential(manifest, 'vespiary');
    const given = join(config, 'mcp.env');
    const handed = join(dir, 'run', '1.env');

    const none = runScript(script, ['1']);
    assert.equal(none.status, 0, none.stderr);
    await assertAccessible(handed, false, 'no token, no MCP server');

    await writeFile(given, `${TOKEN}\nLD_PRELOAD=/tmp/evil.so\n`, {
      mode: 0o600,
    });
    const accepted = runScript(script, ['1']);
    assert.equal(accepted.status, 0, accepted.stderr);
    const copied = await readFile(handed, 'utf8');
    assert.equal(copied, `${TOKEN}\n`);
    await assertAccessible(given, true, 'restarts read it again');

    for (const line of [
      'LD_PRELOAD=/tmp/evil.so',
      `${TOKEN} LD_PRELOAD=/tmp/evil.so`,
      'VESPIARY_MCP_TOKEN="vsp_tok_abc" LD_PRELOAD=/tmp/evil.so',
      "VESPIARY_MCP_TOKEN='vsp_tok_abc'",
      'VESPIARY_MCP_TOKEN=$(id)',
    ]) {
      await writeFile(given, `${line}\n${TOKEN}\n`, { mode: 0o600 });
      const refused = runScript(script, ['1']);
      assert.equal(refused.status, 1, line);
      assert.match(refused.stderr, /not a token/);
      await assertAccessible(handed, false);
    }

    const shadow = join(dir, 'shadow');
    await writeFile(shadow, `${TOKEN}\n`, { mode: 0o600 });
    await rm(given);
    await symlink(shadow, given);
    const linked = runScript(script, ['1']);
    assert.equal(linked.status, 1);
    assert.match(linked.stderr, /not a regular file/);

    await rm(given);
    await writeFile(given, `${TOKEN}\n`, { mode: 0o640 });
    await chmod(given, 0o640);
    const open = runScript(script, ['1']);
    assert.equal(open.status, 1);
    assert.match(open.stderr, /mode 640/);

    await chmod(given, 0o600);
    const foreign = runScript(script, ['1'], { writer: '999999' });
    assert.equal(foreign.status, 1);
    assert.match(foreign.stderr, /is not its writer's/);

    const strange = runScript(script, ['1;rm']);
    assert.equal(strange.status, 2);
  });

  it('reads the token from the directory root entered, even when the daemon swaps it for a link right after the check', async () => {
    const { manifest, config } = await installHere();
    const elsewhere = join(dir, 'elsewhere');

    await mkdir(elsewhere);
    await writeFile(join(config, 'mcp.env'), `${TOKEN}\n`, { mode: 0o600 });
    await writeFile(join(elsewhere, 'mcp.env'), 'VESPIARY_MCP_TOKEN=theirs\n', {
      mode: 0o600,
    });

    const raced = runScript(
      renderCodexCredential(manifest, 'vespiary'),
      ['1'],
      { swapDir: { dir: config, to: elsewhere } }
    );
    assert.equal(raced.status, 0, raced.stderr);
    const copied = await readFile(join(dir, 'run', '1.env'), 'utf8');
    assert.equal(copied, `${TOKEN}\n`);
  });
});

describe('codex instance token, raced', () => {
  it('never waits on a FIFO, follows a link or reads more than it checked, whatever the daemon swaps in after the check', async () => {
    const { manifest, config } = await installHere();
    const script = renderCodexCredential(manifest, 'vespiary');
    const given = join(config, 'mcp.env');
    const handed = join(dir, 'run', '1.env');
    const shadow = join(dir, 'shadow');

    await writeFile(shadow, `${TOKEN}\n`, { mode: 0o600 });
    await writeFile(given, `${TOKEN}\n`, { mode: 0o600 });

    const fifo = runScript(script, ['1'], {
      swapFile: { name: 'mcp.env', to: 'fifo' },
    });
    assert.equal(fifo.status, 1);
    assert.match(fifo.stderr, /empty/);
    await assertAccessible(handed, false);

    await rm(given);
    await writeFile(given, `${TOKEN}\n`, { mode: 0o600 });
    const linked = runScript(script, ['1'], {
      swapFile: { name: 'mcp.env', to: shadow },
    });
    assert.equal(linked.status, 1);
    assert.match(linked.stderr, /unreadable/);
    await assertAccessible(handed, false);

    await rm(given);
    await writeFile(given, `${TOKEN}\n`, { mode: 0o600 });
    const grown = runScript(script, ['1'], {
      growFile: { name: 'mcp.env', bytes: 10_000 },
    });
    assert.equal(grown.status, 1);
    assert.match(grown.stderr, /too large/);
    await assertAccessible(handed, false);
    assert.deepEqual(statAnswers(dir, '/copy'), ['4097'], 'read no more');
    await assertAccessible(join(dir, 'run', '1.held'), false);
  });
});

describe('codex instance start', () => {
  it("runs Codex with the daemon's flags, word by word", async () => {
    const { manifest, config } = await installHere();
    const layout = codexLayout(manifest);
    const script = renderCodexRun(manifest);

    await mkdir(layout.binDir, { recursive: true });
    await writeFile(layout.binary, '#!/bin/bash\nprintf "%s\\n" "$@"\n', {
      mode: 0o755,
    });
    await writeFile(
      join(config, 'codex.env'),
      'CODEX_ARGS=app-server --remote-control --listen unix://\n'
    );

    const started = runScript(script, ['1']);
    assert.equal(started.status, 0, started.stderr);
    assert.deepEqual(started.stdout.trim().split('\n'), [
      'app-server',
      '--remote-control',
      '--listen',
      'unix://',
    ]);

    await writeFile(join(config, 'codex.env'), 'CODEX_ARGS=$(id)\n');
    const refused = runScript(script, ['1']);
    assert.equal(refused.status, 2);
    assert.match(refused.stderr, /not a plain word/);
    assert.equal(refused.stdout, '');
  });

  it('loads only what root wrote, never a file the daemon writes', () => {
    const options = codexInstallOptions({ instances: 1 });
    const unit = renderCodexUnit(codexInstallManifest(options), options);
    const loaded = [...unit.matchAll(/^EnvironmentFile=-?(\S+)$/gm)].map(
      match => match[1]
    );

    assert.deepEqual(loaded, [`${CODEX_CREDENTIALS_DIR}/%i.env`]);
    assert.match(unit, /^ExecStartPre=\+\S+\/codex-credential %i$/m);
    assert.match(unit, /^ExecStart=\S+\/codex-run %i$/m);
    assert.doesNotMatch(unit, /LoadCredential/);
  });
});

describe('codex scripts', () => {
  it('parse as bash', async () => {
    const { manifest } = await installHere();

    for (const script of [
      renderCodexCredential(manifest, 'vespiary'),
      renderCodexRun(manifest),
    ]) {
      const parsed = spawnSync('bash', ['-n'], {
        input: script,
        encoding: 'utf8',
      });

      assert.equal(parsed.status, 0, parsed.stderr);
    }
  });
});

describe('codex doctor', () => {
  it("says when the server unit still has systemd read the daemon's files", async () => {
    const options = codexInstallOptions({ instances: 1 });
    const manifest = codexInstallManifest(options);
    const path = join(dir, 'runners-codex.json');
    const unit = join(dir, 'vespiary-codex@.service');
    const runningPool = /** @type {any} */ ({
      name: 'codex',
      kind: 'codex',
      desired: 'running',
      instances: 0,
      options: {},
    });

    await writeFile(path, JSON.stringify(manifest));
    await writeFile(
      unit,
      '[Service]\nEnvironmentFile=/var/lib/vespiary-codex/config/%i/codex.env\n'
    );

    /**
     * The server unit's check.
     *
     * @returns {Promise<any>} The check
     */
    const serverCheck = async () => {
      const checks = await codexDoctor(
        { enabled: true, manifest: path },
        [{ pool: runningPool, slots: [] }],
        { systemdDir: dir, polkitRule: join(dir, 'missing.rules') }
      );

      return checks.find(
        check => check.name === 'unit vespiary-codex@.service'
      );
    };

    const old = await serverCheck();
    assert.equal(old?.ok, false);
    assert.match(old?.detail, /install runners --kind codex again/);

    await writeFile(unit, renderCodexUnit(manifest, options));
    const current = await serverCheck();
    assert.equal(current?.ok, true);
  });

  it("says when systemd writes sign-ins into the daemon's own directory", async () => {
    const { manifest } = await installHere();
    const path = join(dir, 'runners-codex-output.json');

    await writeFile(path, JSON.stringify(manifest));
    // This user stands for the daemon's: a directory of its own.
    await mkdir(codexLayout(manifest).outDir, { recursive: true });

    const checks = await codexDoctor({ enabled: true, manifest: path }, [], {
      systemdDir: dir,
      polkitRule: join(dir, 'missing.rules'),
    });
    const output = checks.find(check => check.name === 'codex output');

    assert.equal(output?.status, 'warn');
    assert.match(
      output?.detail ?? '',
      /run sudo vespiary install runners --kind codex again/
    );
  });

  it('keeps a stale server unit a warning when no Codex pool needs it', async () => {
    const options = codexInstallOptions({ instances: 1 });
    const manifest = codexInstallManifest(options);
    const path = join(dir, 'runners-codex-stale.json');
    const units = join(dir, 'stale-units');

    await mkdir(units, { recursive: true });
    await writeFile(path, JSON.stringify(manifest));
    await writeFile(
      join(units, 'vespiary-codex@.service'),
      '[Service]\nEnvironmentFile=/var/lib/vespiary-codex/config/%i/codex.env\n'
    );

    const checks = await codexDoctor({ enabled: true, manifest: path }, [], {
      systemdDir: units,
      polkitRule: join(units, 'missing.rules'),
    });
    const unit = checks.find(
      check => check.name === 'unit vespiary-codex@.service'
    );

    assert.equal(unit?.status, 'warn');
    assert.doesNotMatch(unit?.detail ?? '', /only needed/);
  });
});

describe('codex doctor by its pools', () => {
  it('notes a missing install when no Codex pool targets this node', async () => {
    const checks = await codexDoctor(
      { enabled: true, manifest: join(dir, 'none.json') },
      []
    );
    const install = checks.find(check => check.name === 'codex install');

    assert.equal(install?.status, 'info');
    assert.equal(install?.ok, true);
    assert.equal(
      install?.detail,
      'not installed: only needed to run pools on this node'
    );
  });

  it('warns while the Codex pool is stopped, and fails once it should run', async () => {
    const pool = /** @type {any} */ ({
      name: 'codex',
      kind: 'codex',
      desired: 'stopped',
      instances: 0,
      options: {},
    });
    /**
     * The install check with the pool in one state.
     *
     * @param {string} desired - The pool's desired state
     * @returns {Promise<any>} The check
     */
    const installWith = async desired => {
      const checks = await codexDoctor(
        { enabled: true, manifest: join(dir, 'none.json') },
        [{ pool: { ...pool, desired }, slots: [] }]
      );

      return checks.find(check => check.name === 'codex install');
    };

    const stopped = await installWith('stopped');
    assert.equal(stopped?.status, 'warn');
    assert.equal(stopped?.ok, true);

    const running = await installWith('running');
    assert.equal(running?.ok, false);
  });
});
