import assert from 'node:assert/strict';
import { mkdtempDisposable, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { inspect } from 'node:util';

import { KeyMask } from '#core/key-mask.mjs';
import { MaskedLog } from '#core/masked-log.mjs';

import { gateSpec } from '../completion-gate.mjs';
import { STATUS_ERROR_MAX } from '../constants.mjs';
import { describeFailure } from '../failure.mjs';
import { finishGate } from '../run-gate.mjs';
import { createSupervisor } from '../supervisor.mjs';
import { describeExit } from '../wrapper-usage.mjs';

const KEY = 'zq7Vb2Nd9Xk4Rt6Wm1Pc8Lf3';
const GITHUB = `ghp_${'aB3dE6gH'.repeat(4)}`;
const DONE = { code: 0, signal: null, spawnError: null };
const PASSED = '✔ works (0.1ms)\n'.repeat(3000);

/**
 * Runs one check after an agent that always succeeds.
 *
 * @param {string} printed - What the check prints
 * @param {{ command?: string[] }} [options] - Instead of a check that fails
 */
const runCheck = async (
  printed,
  { command = ['/bin/sh', '-c', 'cat printed; exit 1'] } = {}
) => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'vsp-run-gate-'));
  const cwd = dir.path;
  await writeFile(join(cwd, 'printed'), printed);
  const mask = new KeyMask([KEY]);
  let log = '';
  const output = new MaskedLog(mask, bytes => {
    log += bytes;
  });
  using supervisor = createSupervisor({
    cancelGraceMs: 1000,
    stopFile: join(cwd, 'stop'),
  });
  /** @type {string[]} */
  const prompts = [];
  const run = {
    spec: {
      cwd,
      timeoutMs: 30_000,
      attempt: 1,
      gate: gateSpec([command], ['VESPIARY_RESUME_SESSION'], process.env, cwd),
    },
    files: { scratch: cwd, result: join(cwd, 'result') },
    env: { PATH: process.env.PATH, VESPIARY_TOKEN: KEY },
    mode: 0o600,
    mask,
  };
  const collector = {
    result: () => ({ isError: false, sessionId: 'session' }),
    resetTurn() {},
  };
  const ended = await finishGate(
    /** @type {any} */ (run),
    supervisor,
    /** @type {any} */ ({ output, collector }),
    async (_run, _supervisor, { stdin }) => {
      if (stdin) {
        const prompt = await readFile(join(cwd, 'gate-feedback'), 'utf8');
        prompts.push(prompt);
      }
      return DONE;
    }
  );
  output.flush();
  const status = describeExit(
    /** @type {any} */ (run),
    { ...ended, reason: supervisor.reason },
    /** @type {any} */ ({ usage: [] })
  );
  const stored = describeFailure(
    /** @type {any} */ ({ stopping: null, token: KEY, state: {} }),
    /** @type {any} */ (status),
    ''
  );
  return {
    error: ended.setupError ?? '',
    stored,
    prompt: prompts[0] ?? '',
    log,
  };
};

/** @param {number} count - Failed tests */
const nodeOutput = count => {
  const names = Array.from({ length: count }, (_, index) => `breaks ${index}`);
  const failures = names.map(
    name =>
      `test at src/a.test.mjs:1:1\n✖ ${name} (1ms)\n  Error: no\n${'      at async place (file:///a.mjs:1:1)\n'.repeat(60)}`
  );
  return `${PASSED}ℹ fail ${count}\n\n✖ failing tests:\n\n${failures.join('\n')}`;
};

describe('a failed check', () => {
  it('names every failed test and shows the end of the output', async () => {
    const { error, prompt } = await runCheck(`${nodeOutput(12)}\nlast words\n`);
    for (const text of [error, prompt]) {
      assert.match(
        text,
        /^blocked: gate failing\n\["\/bin\/sh".*\] \(1\)\nFailed tests:\n/
      );
      for (let index = 0; index < 12; index++) {
        assert.ok(text.includes(`✖ breaks ${index} (`), `${index} in ${text}`);
      }
      assert.ok(text.includes('src/a.test.mjs:1:1'));
      assert.match(text, /last words/);
      assert.doesNotMatch(text, /✔ works/);
    }
    assert.ok(error.length <= STATUS_ERROR_MAX);
    assert.ok(error.endsWith('last words'));
    assert.ok(prompt.length > 5000 && prompt.length < 6500);
  });

  it('keeps room for the end when hundreds of tests fail', async () => {
    const { error } = await runCheck(`${nodeOutput(300)}\nlast words\n`);
    assert.match(error, /✖ breaks \d+ \(/);
    assert.ok(error.length <= STATUS_ERROR_MAX);
    assert.ok(error.endsWith('last words'));
  });

  for (const line of [
    'not ok 3 - adds numbers',
    'FAILED tests/test_a.py::test_add - assert 1 == 2',
    '--- FAIL: TestAdd (0.00s)',
    '  ● math › adds numbers',
    '\u001b[31m × math > adds numbers\u001b[39m',
  ]) {
    it(`finds the name in ${JSON.stringify(line)}`, async () => {
      const { error } = await runCheck(`${line}\n${'detail\n'.repeat(3000)}`);
      const name = /(?:adds numbers|test_add|TestAdd)/;
      assert.match(error, name);
    });
  }

  it('names the failed tests of every list', async () => {
    const { stored, prompt } = await runCheck(
      `${nodeOutput(1).replaceAll('breaks 0', 'breaks in a')}\n${nodeOutput(1)}`.replaceAll(
        PASSED,
        ''
      )
    );
    for (const text of [stored, prompt]) {
      assert.match(text, /✖ breaks in a \(/);
      assert.match(text, /✖ breaks 0 \(/);
    }
  });

  it('names no line that is not a failed test', async () => {
    const { error } = await runCheck(
      `${[
        '  ● Console',
        '✖ 2 problems (1 error, 1 warning)',
        'not ok 1 - known # TODO later',
        'not ok 2 - left out # SKIP',
        'not ok 3 - real',
      ].join('\n')}\n${'detail\n'.repeat(3000)}`
    );
    assert.match(error, /Failed tests:\nnot ok 3 - real\nEnd of the output:/);
  });

  it('names the failed tests below the word of a header', async () => {
    const { error } = await runCheck(
      `✔ rejects bad bearer tokens (4ms)\n${nodeOutput(12)}`
    );
    for (let index = 0; index < 12; index++) {
      assert.ok(error.includes(`✖ breaks ${index} (`), `${index} in ${error}`);
    }
  });

  it('names what follows a test with the word of a header', async () => {
    const { prompt } = await runCheck(
      ['✖ takes a token: value (1ms)', '✖ second (1ms)', 'last words'].join(
        '\n'
      )
    );
    assert.match(prompt, /✖ takes a token/);
    assert.match(prompt, /✖ second \(1ms\)/);
  });

  it('shows the end of an output without test names', async () => {
    const { error, prompt } = await runCheck(
      `${'ok\n'.repeat(9000)}src/a.ts(3,1): error TS1005: ';' expected.\n`
    );
    assert.ok(error.endsWith("error TS1005: ';' expected."));
    assert.match(prompt, /error TS1005/);
    assert.doesNotMatch(error, /Failed tests/);
  });

  it('says that a command could not start, without a key in its name', async () => {
    const { error } = await runCheck('', { command: [`no-${KEY}-tool`] });
    assert.match(error, /^blocked: gate failing\n.+ENOENT\)$/);
    assert.ok(!error.includes(KEY));
  });
});

describe('secrets in the output of a check', () => {
  for (const [name, secret] of [
    ['a key of the job', KEY],
    ['a token that only its prefix tells', GITHUB],
  ]) {
    /** @param {string} text - What somebody can read */
    const assertHidden = text => {
      for (let at = 0; at <= secret.length - 8; at++) {
        assert.ok(!text.includes(secret.slice(at, at + 8)), text);
      }
    };

    it(`leaves no half of ${name} where a text is cut`, async () => {
      // Without spaces, so that every cut goes through a secret.
      const { error, prompt } = await runCheck(
        `${`${secret},`.repeat(1000)}and-more-here\n`
      );
      assertHidden(error + prompt);
      assert.match(error, /\[redacted\]/);
    });

    it(`leaves no half of ${name} where the kept output starts`, async () => {
      // Masking the key block leaves next to nothing after the half secret.
      const block = `\n-----BEGIN PRIVATE KEY-----\n${'c2VjcmV0IGtleQ\n'.repeat(9000)}`;
      const half = secret.length / 2;
      const { error, prompt } = await runCheck(
        `${secret}${block.slice(0, 48 * 1024 - half)}`
      );
      assertHidden(error + prompt);
      assert.doesNotMatch(error + prompt, /c2VjcmV0/);
    });
  }

  const cookies = [1, 2].map(
    id => `sid${id}=Pa55phraseQwertyuiop; Path=/; HttpOnly; SameSite=Lax`
  );
  const headers = inspect({ headers: { 'set-cookie': cookies } });
  for (const [name, text] of [
    ['a list of cookies', headers],
    ['a list of cookies in a diff', headers.replaceAll(/^/gm, '+ ')],
    ['a header', 'Authorization: Basic\n  Pa55phraseQwertyuiop'],
    ['a password', 'password:\n  Pa55phraseQwertyuiop'],
    [
      'a header in a box',
      "│ 'Authorization': 'Basic      │\n│ Pa55phraseQwertyuiop' │",
    ],
  ]) {
    it(`stay hidden below the start of ${name}, wherever it is cut`, async () => {
      const after = 'some words here\n'.repeat(400);
      for (const from of [1500, 5500]) {
        for (let length = from; length < from + 420; length += 30) {
          const { stored, prompt } = await runCheck(
            `${'before it\n'.repeat(700)}${text}\n${after.slice(0, length)}\n`
          );
          assert.doesNotMatch(stored, /Pa55phrase/);
          assert.doesNotMatch(prompt, /Pa55phrase/);
        }
      }
    });
  }

  for (const [name, printed] of [
    [
      'that a test logged and then compared',
      "{ cookie: 'theme=dark; sid=Pa55phraseQwertyuiop' }\n✖ sid (1ms)\n\n✖ failing tests:\n\ntest at a.mjs:1:1\n✖ sid (1ms)\n  + 'Pa55phraseQwertyuiop'\n  - 'other'\n",
    ],
    [
      'that pytest compared',
      "cookie: sid=Pa55phraseQwertyuiop\nFAILED test_api.py::test_sid - AssertionError: assert 'Pa55phraseQw...'\n",
    ],
  ]) {
    it(`hide a value ${name}`, async () => {
      const { stored, prompt } = await runCheck(printed);
      assert.doesNotMatch(stored + prompt, /Pa55phrase/);
      assert.match(stored, /Failed tests:\n[\s\S]*sid/);
    });
  }

  it('stay hidden if the kept output starts inside a private key', async () => {
    const lines = 'c2VjcmV0IGtleQ\n'.repeat(100);
    const begin = '-----BEGIN PRIVATE KEY-----\n';
    const end = '-----END PRIVATE KEY-----\n';
    const more = `${begin}${lines.repeat(90)}`.slice(0, 48 * 1024 - 900);
    const { error, prompt } = await runCheck(`${begin}${lines}${end}${more}`);
    assert.doesNotMatch(error + prompt, /c2VjcmV0/);
  });
});
