import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { waitUntil } from '#test/wait.mjs';

import {
  CLAUDE_LOGIN_FLOWS,
  CODEX_LOGIN_FLOWS,
  COPILOT_LOGIN_FLOWS,
  GROK_LOGIN_FLOWS,
} from '../login-flows.mjs';
import {
  objection,
  plainText,
  readLoginOutput,
  stripTerminalStrings,
} from '../login-output.mjs';
import { startPipeTerminal, startTmuxTerminal } from '../login-terminal.mjs';

/** @import { LoginFlow } from '../types.d.ts' */
/** @import { Tmux } from '#orchestrator/types.d.ts' */

const [claudeai, , setupToken] = /** @type {LoginFlow[]} */ (
  CLAUDE_LOGIN_FLOWS
);
const [codex] = /** @type {LoginFlow[]} */ (CODEX_LOGIN_FLOWS);
const [grok] = /** @type {LoginFlow[]} */ (GROK_LOGIN_FLOWS);

describe('reading sign-in output', () => {
  it('rejects Copilot device links on unrelated subdomains', () => {
    const [flow] = /** @type {LoginFlow[]} */ (COPILOT_LOGIN_FLOWS);
    const url = 'https://pages.github.com/login/device';
    assert.equal(readLoginOutput(flow, url).url, null);
    const answer = /** @type {const} */ ({
      state: 'waiting_for_user',
      userCode: null,
      detail: null,
    });
    assert.match(
      String(objection(flow, { ...answer, url })),
      /not on github\.com/
    );
    assert.equal(
      objection(flow, { ...answer, url: 'https://github.com/login/device' }),
      null
    );
  });

  it('drops escape sequences and control characters', () => {
    assert.equal(
      plainText('\u001b[94mhttps://x\u001b[0m\r\n\u001b]0;title\u0007a\u0008b'),
      'https://x\nab'
    );
  });

  it('strips C1 colours and both forms of terminal strings', () => {
    assert.equal(plainText('\u009b31mred\u009b0m'), 'red');
    for (const start of [
      '\u001bP',
      '\u001bX',
      '\u001b^',
      '\u001b_',
      '\u0090',
      '\u0098',
      '\u009d',
      '\u009e',
      '\u009f',
    ]) {
      assert.equal(plainText(`a${start}hidden\ntext\u009cb`), 'ab');
      assert.equal(plainText(`a${start}hidden`), 'a');
    }
  });

  it('keeps split terminal strings hidden and fails closed on corrupt text', () => {
    const strip = stripTerminalStrings();
    assert.equal(strip('a\u001b'), 'a');
    assert.equal(strip(']hidden\u001b'), '');
    assert.equal(strip('\\b\u0090hidden'), 'b');
    assert.equal(strip('\ufffd\u009c'), '');
    assert.equal(strip('untrusted'), '');
  });

  it('takes only links on the flow hosts, without userinfo', () => {
    const output = readLoginOutput(
      codex,
      [
        'https://auth.openai.com.evil.example/codex/device',
        'https://user:pass@auth.openai.com/codex/device',
        'http://auth.openai.com/codex/device',
        'Open (https://auth.openai.com/codex/device).',
      ].join('\n')
    );
    assert.equal(output.url, 'https://auth.openai.com/codex/device');
  });

  it('reads a device code only right after its label', () => {
    const early = readLoginOutput(codex, 'ref WXYZ-99999\nnothing else');
    assert.equal(early.userCode, null);
    const late = readLoginOutput(
      codex,
      `2. Enter this one-time code (expires in 15 minutes)\n   ABCD-12345\n${' '.repeat(300)}`
    );
    assert.equal(late.userCode, 'ABCD-12345');
    const far = readLoginOutput(
      codex,
      `one-time code${'.'.repeat(300)} ABCD-12345`
    );
    assert.equal(far.userCode, null);
    const xai = readLoginOutput(
      grok,
      'Visit https://accounts.x.ai/device and enter code: QWER-TY12'
    );
    assert.equal(xai.url, 'https://accounts.x.ai/device');
    assert.equal(xai.userCode, 'QWER-TY12');
  });

  it('sees the paste prompt, success, tokens and known failures', () => {
    const prompt = readLoginOutput(
      claudeai,
      'https://claude.com/cai/oauth/authorize?code=true\nPaste code here if prompted >'
    );
    assert.equal(prompt.wantsCode, true);
    assert.equal(prompt.succeeded, false);
    assert.equal(
      readLoginOutput(claudeai, 'Login successful.').succeeded,
      true
    );
    assert.equal(
      readLoginOutput(
        setupToken,
        'token: sk-ant-oat01-abcdefghijklmnopqrstuvwxyz\n'
      ).token,
      'sk-ant-oat01-abcdefghijklmnopqrstuvwxyz'
    );
    assert.equal(
      readLoginOutput(setupToken, 'xsk-ant-oat01-abcdefghijklmnopqrstuvwxyz')
        .token,
      null
    );
    assert.match(
      readLoginOutput(codex, 'Error: failed to request device code: 403')
        .failure ?? '',
      /device code login/
    );
  });
});

describe('pipe sign-in terminal', () => {
  it('rejects a write after exit without exposing the login code', async () => {
    const terminal = await startPipeTerminal({
      name: 'login',
      command: process.execPath,
      args: ['-e', 'process.exit(0)'],
      env: {},
      cwd: process.cwd(),
      tty: false,
    });
    await waitUntil(terminal.exit);
    await assert.rejects(terminal.writeLine('secret-canary'), {
      message: 'login input delivery failed',
    });
  });
});

describe('tmux sign-in terminal', () => {
  it('passes the environment in a file and pastes codes through a buffer', async () => {
    /** @type {any[]} */
    const calls = [];
    const tmux = /** @type {Tmux} */ (
      /** @type {unknown} */ ({
        killSession: async () => calls.push(['kill']),
        newSession: async (/** @type {any} */ options) =>
          calls.push(['new', options]),
        capture: async (/** @type {any} */ options) => {
          calls.push(['capture', options]);
          return 'text';
        },
        pasteText: async (/** @type {string} */ text) =>
          calls.push(['paste', text]),
        sendKeys: async (/** @type {string[]} */ ...keys) =>
          calls.push(['keys', ...keys]),
        paneState: async () => ({ dead: true, exitStatus: 0 }),
      })
    );
    const { mkdtemp, readdir, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const runDir = await mkdtemp(join(tmpdir(), 'vsp-login-tmux-'));
    const terminal = await startTmuxTerminal(
      {
        name: 'vespiary-login-acc_1',
        command: 'claude',
        args: ['auth', 'login'],
        env: { CLAUDE_CONFIG_DIR: '/secret/home' },
        cwd: '/home',
        tty: true,
      },
      { runDir, tmux, nodePath: 'node' }
    );
    const [, created] = calls[1];
    assert.equal(created.cwd, '/home');
    assert.equal(created.width, 2000);
    assert.deepEqual(created.argv.slice(-3), ['claude', 'auth', 'login']);
    assert.doesNotMatch(JSON.stringify(created.argv), /secret/);
    const files = await readdir(runDir);
    assert.equal(files.length, 1);

    const text = await terminal.read();
    assert.equal(text, 'text');
    await terminal.writeLine('code#state');
    assert.deepEqual(calls.slice(-2), [
      ['paste', 'code#state'],
      ['keys', 'Enter'],
    ]);
    const exit = await terminal.exit();
    assert.deepEqual(exit, { code: 0 });
    await terminal.stop();
    assert.deepEqual(calls.at(-1), ['kill']);
    await rm(runDir, { recursive: true, force: true });
  });
});
