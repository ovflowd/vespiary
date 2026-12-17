import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  planRuntimeInstall,
  runRuntimeInstall,
  runtimeBinDir,
  runtimeNextSteps,
  runtimeStepCommand,
} from '../runtime-installers.mjs';

/** @import { RuntimeHost, RuntimeStep } from '../runtime-types.d.ts' */

/**
 * A machine with the given platform and tools on PATH.
 *
 * @param {string} platform - `process.platform`
 * @param {string} arch - `process.arch`
 * @param {string[]} [tools] - Commands `which` finds
 * @param {string | null} [binDir] - Where uv and pipx put tool commands
 * @returns {RuntimeHost} The host
 */
const host = (platform, arch, tools = [], binDir = '/usr/bin') => ({
  platform,
  arch,
  env: { PATH: '/usr/bin' },
  which: async name => (tools.includes(name) ? `/usr/bin/${name}` : null),
  binDir: async () => binDir,
});

/**
 * The command lines of a plan.
 *
 * @param {RuntimeStep[]} steps - The plan
 * @returns {string[]} One line per step
 */
const lines = steps => steps.map(runtimeStepCommand);

describe('install runtime', () => {
  it("installs Ollama the way each platform's docs say, then pulls", async () => {
    const request = {
      runtime: /** @type {const} */ ('ollama'),
      model: 'qwen3-coder:30b',
      skipInstall: false,
    };
    const linux = await planRuntimeInstall(request, host('linux', 'x64'));
    assert.deepEqual(lines(linux), [
      'curl -fsSL https://ollama.com/install.sh -o install.sh && bash install.sh',
      'ollama pull qwen3-coder:30b',
    ]);
    assert.ok(linux[1] && linux[1].timeoutMs > (linux[0]?.timeoutMs ?? 0));

    const mac = await planRuntimeInstall(
      request,
      host('darwin', 'arm64', ['brew'])
    );
    assert.deepEqual(lines(mac).slice(0, 2), [
      'brew install ollama',
      'brew services start ollama',
    ]);

    const windows = await planRuntimeInstall(
      { ...request, model: null },
      host('win32', 'x64')
    );
    assert.match(
      lines(windows)[0] ?? '',
      /^winget install --id Ollama\.Ollama/
    );

    await assert.rejects(planRuntimeInstall(request, host('darwin', 'x64')), {
      code: 'E_INVALID',
      message: /Homebrew/,
    });
    await assert.rejects(planRuntimeInstall(request, host('freebsd', 'x64')), {
      code: 'E_INVALID',
    });
  });

  it('installs mlx-lm with uv or pipx on Apple silicon only', async () => {
    const request = {
      runtime: /** @type {const} */ ('mlx'),
      model: 'mlx-community/Qwen3-4bit',
      skipInstall: false,
    };
    const uv = await planRuntimeInstall(
      request,
      host('darwin', 'arm64', ['uv', 'pipx'])
    );
    assert.deepEqual(lines(uv), [
      'uv tool install mlx-lm',
      'mlx_lm.generate --model mlx-community/Qwen3-4bit --prompt ok --max-tokens 1',
    ]);
    const pipx = await planRuntimeInstall(
      request,
      host('darwin', 'arm64', ['pipx'])
    );
    assert.equal(lines(pipx)[0], 'pipx install mlx-lm');
    await assert.rejects(planRuntimeInstall(request, host('darwin', 'arm64')), {
      message: /uv or pipx/,
    });
    await assert.rejects(
      planRuntimeInstall(
        { ...request, skipInstall: true },
        host('linux', 'arm64', ['uv'])
      ),
      { code: 'E_INVALID', message: /Apple silicon/ }
    );
  });

  it('runs mlx-lm by full path when uv puts it off PATH', async () => {
    const request = {
      runtime: /** @type {const} */ ('mlx'),
      model: 'm',
      skipInstall: false,
    };
    const offPath = host('darwin', 'arm64', ['uv'], '/Users/me/.local/bin');
    const steps = await planRuntimeInstall(request, offPath);
    assert.equal(
      lines(steps)[1],
      '/Users/me/.local/bin/mlx_lm.generate --model m --prompt ok --max-tokens 1'
    );
    const binDir = await runtimeBinDir('mlx', offPath);
    assert.equal(binDir, '/Users/me/.local/bin');
    assert.deepEqual(runtimeNextSteps('mlx', 'm', binDir).slice(0, 2), [
      'start the server: /Users/me/.local/bin/mlx_lm.server --model m --host 127.0.0.1 --port 8080',
      'vespiary config set providers.mlx.command /Users/me/.local/bin/mlx_lm.server',
    ]);

    const installed = host('darwin', 'arm64', ['uv', 'mlx_lm.generate'], '/x');
    const onPath = await runtimeBinDir('mlx', installed);
    assert.equal(onPath, null);
    const unknown = host('darwin', 'arm64', ['pipx'], null);
    const unanswered = await runtimeBinDir('mlx', unknown);
    assert.equal(unanswered, null);
  });

  it('stops at the first failed step', async () => {
    const steps = await planRuntimeInstall(
      { runtime: 'mlx', model: 'm', skipInstall: false },
      host('darwin', 'arm64', ['uv'])
    );
    /** @type {string[]} */
    const seen = [];
    const results = await runRuntimeInstall(steps, {
      env: {},
      onStep: step => seen.push(step.kind),
      run: async () => ({
        code: 1,
        stdout: '',
        stderr: 'error: no network\n',
      }),
    });

    assert.deepEqual(seen, ['install']);
    assert.deepEqual(
      results.map(result => [result.ok, result.error]),
      [[false, 'error: no network']]
    );

    const ok = await runRuntimeInstall(steps, {
      env: {},
      run: async () => ({ code: 0, stdout: '', stderr: '' }),
    });
    assert.deepEqual(
      ok.map(result => result.ok),
      [true, true]
    );
  });

  it('says what to do next', () => {
    assert.match(
      runtimeNextSteps('ollama', 'qwen3-coder:30b').join('\n'),
      /OLLAMA_CONTEXT_LENGTH[\s\S]*swarm use ollama:qwen3-coder:30b/
    );
    assert.match(runtimeNextSteps('mlx', null)[0] ?? '', /mlx_lm\.server/);
  });
});
