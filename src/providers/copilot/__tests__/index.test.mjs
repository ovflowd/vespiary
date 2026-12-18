import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { defaultSettings } from '#config/settings.mjs';

import {
  buildOptions,
  LOGIN_ACCOUNT,
  MCP,
  noSecretIn,
  TOKEN,
} from '../../__tests__/fixtures/build-options.mjs';
import { COPILOT_LOGIN_FLOWS } from '../../login-flows.mjs';
import { readLoginOutput } from '../../login-output.mjs';
import { adapterRoleProblem } from '../../roles.mjs';
import { createCopilotAdapter } from '../index.mjs';

/** @import { LoginFlow } from '../../types.d.ts' */

const FAKE_CLI = fileURLToPath(import.meta.resolve('#test/fake-login.mjs'));

describe('copilot', () => {
  const adapter = createCopilotAdapter();
  const settings = defaultSettings().providers.copilot;

  it('runs a job with the prompt on stdin, JSONL out, every tool allowed and no questions', () => {
    const run = adapter.buildExec(
      buildOptions({ settings, model: 'gpt-5.3-codex' })
    );
    assert.equal(run.command, 'copilot');
    assert.equal(run.stdin, 'prompt');
    assert.equal(run.parser, 'copilot');
    assert.equal(run.args[run.args.indexOf('-C') + 1], '/work/tree');
    for (const flag of [
      '--output-format=json',
      '--stream=off',
      '--no-ask-user',
      '--no-auto-update',
      '--allow-all-tools',
      '--disable-builtin-mcps',
      '--model=gpt-5.3-codex',
      '--add-dir=/jobs/j_1/scratch',
      '--add-dir=/repos/demo/.git',
    ]) {
      assert.ok(run.args.includes(flag), flag);
    }
    assert.ok(!run.args.some(arg => arg.startsWith('-p')));
    assert.ok(!run.args.some(arg => arg.startsWith('--resume')));
  });

  it('falls back to the model in its settings, and puts extraArgs last', () => {
    const run = adapter.buildExec(
      buildOptions({
        settings: { ...settings, model: 'claude-sonnet-5', extraArgs: ['-x'] },
      })
    );
    assert.ok(run.args.includes('--model=claude-sonnet-5'));
    assert.equal(run.args.at(-1), '-x');
  });

  it('denies file writes to read-only jobs and gives them no extra roots', () => {
    const run = adapter.buildExec(buildOptions({ settings, mode: 'ro' }));
    assert.ok(run.args.includes('--deny-tool=write'));
    assert.ok(!run.args.some(arg => arg.startsWith('--add-dir')));
  });

  it("names Vespiary's MCP server with the token left in the environment", () => {
    const run = adapter.buildExec(buildOptions({ settings }));
    const flag = run.args.find(arg =>
      arg.startsWith('--additional-mcp-config=')
    );
    assert.ok(flag);
    const config = JSON.parse(flag.slice(flag.indexOf('=') + 1));
    assert.deepEqual(config.mcpServers.vespiary, {
      type: 'http',
      url: MCP.url,
      headers: { Authorization: 'Bearer ${VESPIARY_TOKEN}' },
      tools: ['*'],
    });
    assert.equal(run.env.VESPIARY_TOKEN, TOKEN);
    noSecretIn(run.args);
  });

  it('runs without MCP when the job has none', () => {
    const run = adapter.buildExec(buildOptions({ settings, mcp: null }));
    assert.ok(!run.args.some(arg => arg.startsWith('--additional-mcp-config')));
    assert.equal(run.env.VESPIARY_TOKEN, undefined);
  });

  it("points a login account at its own home and a token account's token at COPILOT_GITHUB_TOKEN", () => {
    const login = adapter.buildExec(
      buildOptions({ settings, account: LOGIN_ACCOUNT })
    );
    assert.deepEqual(login.env.COPILOT_HOME, '/acc/acc_1');
    assert.equal(login.env.COPILOT_GITHUB_TOKEN, undefined);

    const token = adapter.buildExec(
      buildOptions({
        settings,
        account: {
          id: 'acc_2',
          authKind: 'api_key',
          secret: 'github_pat_x',
          home: '/acc/acc_2',
        },
      })
    );
    assert.equal(token.env.COPILOT_GITHUB_TOKEN, 'github_pat_x');
    noSecretIn(token.args);
    assert.ok(!token.args.join(' ').includes('github_pat_x'));
  });

  it('resumes a headless orchestrator turn by session id', () => {
    const run = adapter.buildHeadlessTurn?.(
      buildOptions({ settings, sessionId: 's-1' })
    );
    assert.ok(run);
    assert.ok(run.args.includes('--resume=s-1'));
    assert.equal(run.stdin, 'prompt');
  });

  it('orchestrates in headless mode only', () => {
    const query = {
      role: /** @type {const} */ ('orchestrator'),
      providers: defaultSettings().providers,
    };
    assert.equal(
      adapterRoleProblem(adapter, { ...query, mode: 'headless' }),
      null
    );
    assert.match(
      adapterRoleProblem(adapter, { ...query, mode: 'tmux' }) ?? '',
      /no interactive mode: use mode headless/
    );
    assert.throws(
      () => adapter.buildInteractive(buildOptions({ settings })),
      /headless mode only/
    );
    assert.equal(
      adapterRoleProblem(adapter, {
        role: 'swarm',
        providers: defaultSettings().providers,
      }),
      null
    );
  });

  it("reads Copilot's device sign-in and its plain-text storage question", () => {
    const [flow] = /** @type {LoginFlow[]} */ (COPILOT_LOGIN_FLOWS);
    const asked = readLoginOutput(
      flow,
      'System keychain unavailable. Store token in plaintext config file? (y/N) '
    );
    assert.equal(asked.wantsConsent, true);
    assert.equal(asked.url, null);

    const output = readLoginOutput(
      flow,
      'To authenticate, visit https://github.com/login/device and enter code AB12-CD34.\n' +
        'Failed to open browser. Please visit https://github.com/login/device and enter the code AB12-CD34 manually.\n' +
        'Signed in successfully as octocat.\n'
    );
    assert.equal(output.url, 'https://github.com/login/device');
    assert.equal(output.userCode, 'AB12-CD34');
    assert.equal(output.succeeded, true);
    assert.equal(output.wantsConsent, false);
  });

  describe('detection', () => {
    /** @type {string} */
    let dir;

    before(async () => {
      dir = await mkdtemp(join(tmpdir(), 'vsp-copilot-'));
    });

    after(async () => {
      await rm(dir, { recursive: true, force: true });
    });

    /**
     * Detects with the fake CLI and a home holding `config`.
     *
     * @param {string | null} config - config.json's text, or null for none
     * @returns {ReturnType<typeof adapter.detect>} What was found
     */
    const detectWith = async config => {
      const home = await mkdtemp(join(dir, 'home-'));
      if (config !== null) {
        await mkdir(home, { recursive: true });
        await writeFile(join(home, 'config.json'), config);
      }

      return adapter.detect({
        command: FAKE_CLI,
        env: { PATH: process.env.PATH ?? '', COPILOT_HOME: home },
      });
    };

    it('reads the login from the signed-in users in config.json', async () => {
      const signedIn = await detectWith(
        '{"logged_in_users":[{"host":"https://github.com","login":"octocat"}]}'
      );
      assert.equal(signedIn.installed, true);
      assert.equal(signedIn.version, '1.2.3');
      assert.equal(signedIn.authenticated, true);
      const signedOut = await detectWith('{"logged_in_users":[]}');
      assert.equal(signedOut.authenticated, false);
      const fresh = await detectWith(null);
      assert.equal(fresh.authenticated, false);
    });

    it('does not guess when config.json has another shape', async () => {
      const found = await detectWith('{"banner":"never"}');
      assert.equal(found.installed, true);
      assert.equal(found.authenticated, undefined);
    });

    it('counts a token in its environment as signed in', async () => {
      const home = await mkdtemp(join(dir, 'token-'));
      const found = await adapter.detect({
        command: FAKE_CLI,
        env: {
          PATH: process.env.PATH ?? '',
          COPILOT_HOME: home,
          GH_TOKEN: 'gho_x',
        },
      });
      assert.equal(found.authenticated, true);
    });

    it('looks in ~/.copilot without COPILOT_HOME', async () => {
      const home = await mkdtemp(join(dir, 'user-'));
      await mkdir(join(home, '.copilot'));
      await writeFile(
        join(home, '.copilot', 'config.json'),
        '{"logged_in_users":[{"login":"octocat"}]}'
      );
      const found = await adapter.detect({
        command: FAKE_CLI,
        env: { PATH: process.env.PATH ?? '', HOME: home },
      });
      assert.equal(found.authenticated, true);
    });

    it('reports a missing CLI', async () => {
      const found = await adapter.detect({
        command: join(dir, 'no-such-copilot'),
        env: {},
      });
      assert.equal(found.installed, false);
      assert.equal(found.authenticated, undefined);
    });
  });
});
