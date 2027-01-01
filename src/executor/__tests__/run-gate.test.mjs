/** @import { Job } from '#services/models.d.ts' */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempDisposable, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { inspect } from 'node:util';

import { KeyMask } from '#core/key-mask.mjs';
import { MaskedLog } from '#core/masked-log.mjs';
import { gateFailureInChat } from '#messaging/gate-failure.mjs';
import { parseFindings } from '#src/review/contract.mjs';
import {
  block as reviewBlock,
  finding,
  head,
  paths,
  report as reviewReport,
} from '#test/review.mjs';
import { createProject, createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';
import {
  GATE_FAILURE_PREFIX,
  summarizeGateFailure,
} from '#web/lib/gate-failure.mjs';

import { checkFolders } from '../check-environment.mjs';
import { gateSpec } from '../completion-gate.mjs';
import { STATUS_ERROR_MAX } from '../constants.mjs';
import { describeFailure } from '../failure.mjs';
import { createOutputCollector } from '../output-collector.mjs';
import { finishGate } from '../run-gate.mjs';
import { createSupervisor } from '../supervisor.mjs';
import { describeExit } from '../wrapper-usage.mjs';

const KEY = 'zq7Vb2Nd9Xk4Rt6Wm1Pc8Lf3';
const GITHUB = `ghp_${'aB3dE6gH'.repeat(4)}`;
const DONE = { code: 0, signal: null, spawnError: null };
const PASSED = '✔ works (0.1ms)\n'.repeat(3000);

/** @import { Supervisor } from '../types.d.ts' */
/** @import { TestServices } from '#test/types.d.ts' */

/**
 * Starts the check itself, without the Node.js process that leads its group:
 * for the many runs that are only about the text the check prints.
 *
 * @type {Pick<Supervisor, 'reason' | 'run'>}
 */
const ungrouped = {
  reason: 'exit',
  async run(command, args, { privateFiles: _files, ...options }, onStart) {
    const child = spawn(command, args, options);
    onStart?.(child);
    const [code, signal] = await once(child, 'close');
    return { code, signal, spawnError: null };
  },
};

/**
 * Runs one check after an agent that always succeeds.
 *
 * @param {string} printed - What the check prints
 * @param {{ command?: string[], keys?: string[], recheck?: string, grouped?: boolean }} [options] - Another check, keys of the job, or false for `ungrouped`
 * @returns {Promise<{ error: string; summary: string | undefined; stored: string; prompt: string; log: string; }>}
 */
const runCheck = async (
  printed,
  {
    command = ['/bin/sh', '-c', 'cat printed; exit 1'],
    keys = [KEY],
    recheck,
    grouped = true,
  } = {}
) => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'vsp-run-gate-'));
  const cwd = dir.path;
  await writeFile(join(cwd, 'printed'), printed);
  const mask = new KeyMask(keys);
  let log = '';
  const output = new MaskedLog(mask, bytes => {
    log += bytes;
  });
  using leading = createSupervisor({
    cancelGraceMs: 1000,
    stopFile: join(cwd, 'stop'),
  });
  const supervisor = /** @type {Supervisor} */ (grouped ? leading : ungrouped);
  /** @type {string[]} */
  const prompts = [];
  await using stack = new AsyncDisposableStack();
  const checkDirs = await checkFolders(cwd, stack);
  const run = {
    checkDirs,
    spec: {
      cwd,
      timeoutMs: 30_000,
      attempt: 1,
      gate: {
        ...gateSpec([command], ['VESPIARY_RESUME_SESSION'], process.env, cwd),
        recheck,
      },
    },
    files: { dir: cwd, scratch: cwd, result: join(cwd, 'result') },
    env: { PATH: process.env.PATH, VESPIARY_TOKEN: KEY },
    mode: 0o600,
    mask,
  };
  const collector = {
    result: () => ({ isError: false, sessionId: recheck ? null : 'session' }),
    resetTurn() {},
  };
  const ended = await finishGate(
    /** @type {any} */ (run),
    supervisor,
    /** @type {any} */ ({ output, collector }),
    async (_run, _supervisor, { stdin }) => {
      if (recheck) {
        assert.ok(stdin);
        assert.deepEqual(_run.spec.args, [recheck]);
      }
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
    summary: status.gateFailureSummary,
    stored,
    prompt: prompts[0] ?? '',
    log,
  };
};

/**
 * @param {number} count - Failed tests
 * @returns {string}
 */
const nodeOutput = count => {
  const names = Array.from({ length: count }, (_, index) => `breaks ${index}`);
  const failures = names.map(
    name =>
      `test at src/a.test.mjs:1:1\n✖ ${name} (1ms)\n  Error: no\n${'      at async place (file:///a.mjs:1:1)\n'.repeat(60)}`
  );
  return `${PASSED}ℹ fail ${count}\n\n✖ failing tests:\n\n${failures.join('\n')}`;
};

describe('a failed check', () => {
  it('resumes a clean merge only after its check fails', async () => {
    const { prompt, error } = await runCheck('failed after merge', {
      recheck: 'earlier-session',
    });
    assert.match(prompt, /failed after merge/);
    assert.match(error, /blocked: gate failing/);
  });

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

  it('hides possible header continuations even when they look like tests', async () => {
    const { prompt } = await runCheck(
      ['✖ takes a token: value (1ms)', '✖ second (1ms)', 'last words'].join(
        '\n'
      )
    );
    assert.match(prompt, /✖ takes a token/);
    assert.doesNotMatch(prompt, /✖ second \(1ms\)/);
  });

  it('takes no name from a line that lost its start', async () => {
    // What is kept starts right after the word that says what the line holds.
    const kept = '✖ Pa55phraseQwertyuiop\n'.padEnd(48 * 1024, 'ok\n');
    const { error, prompt } = await runCheck(`password: ${kept}`);
    assert.doesNotMatch(error + prompt, /Failed tests|Pa55phrase/);
    assert.match(prompt, /ok$/m);
  });

  it('takes an output of just the kept length as whole', async () => {
    const printed = '✖ first (1ms)\n'.padEnd(48 * 1024, 'ok\n');
    const { error } = await runCheck(printed);
    assert.match(error, /Failed tests:\n✖ first \(1ms\)\n/);
  });

  it('shows nothing of a long line that lost its start', async () => {
    // What is kept starts right after the word that says what the line holds.
    const kept = `${'x'.repeat(48 * 1024 - 20)}Pa55phraseQwertyuiop`;
    const { stored, prompt } = await runCheck(`password: ${kept}`);
    assert.doesNotMatch(stored + prompt, /Pa55phrase/);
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
            `${'before it\n'.repeat(700)}${text}\n${after.slice(0, length)}\n`,
            { grouped: false }
          );
          assert.doesNotMatch(stored, /Pa55phrase/);
          assert.doesNotMatch(prompt, /Pa55phrase/);
        }
      }
    });
  }

  it('stay hidden after a quote far above that never closes', async () => {
    const { stored, prompt } = await runCheck(
      `api_key: "cut\n${'ok\n'.repeat(3000)}password="Pa55phraseQwertyuiop"\n`
    );
    assert.doesNotMatch(stored + prompt, /Pa55phrase/);
  });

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
      assert.match(stored, /cookie: \[redacted\]/);
    });
  }

  for (const [name, begin] of [
    ['a private key', '-----BEGIN PRIVATE KEY-----'],
    [
      'a private key with colors in its first line',
      '-----BEGIN \u001b[1mPRIVATE KEY-----',
    ],
  ]) {
    it(`are no test names inside ${name}`, async () => {
      const { stored, prompt } = await runCheck(
        `${begin}\n✖ Pa55phraseQwertyuiop\n-----END PRIVATE KEY-----\n`
      );
      assert.doesNotMatch(stored + prompt, /Failed tests|Pa55phrase/);
    });
  }

  it('hide a key of the job that a control sequence splits', async () => {
    // A key that only the job knows, not Vespiary's own token.
    const own = 'Qw5Er7Ty9Ui1Op3As6Df8Gh0';
    const { stored, prompt } = await runCheck(
      `${own.slice(0, 12)}\u001b(B${own.slice(12)}\n`,
      { keys: [KEY, own] }
    );
    assert.ok(!(stored + prompt).includes(own), prompt);
  });

  it('stay hidden if the kept output starts inside a private key', async () => {
    const lines = 'c2VjcmV0IGtleQ\n'.repeat(100);
    const begin = '-----BEGIN PRIVATE KEY-----\n';
    const end = '-----END PRIVATE KEY-----\n';
    const more = `${begin}${lines.repeat(90)}`.slice(0, 48 * 1024 - 900);
    const { error, prompt } = await runCheck(`${begin}${lines}${end}${more}`);
    assert.doesNotMatch(error + prompt, /c2VjcmV0/);
  });
});

/**
 * @param {TestServices} t - Fresh store
 * @param {string} error - Gate evidence
 * @param {string} summary - Compact failure
 * @returns {Promise<Job>}
 */
async function settleCheck(t, error, summary) {
  const { queue } = t.services;
  const job = await queue.enqueue(
    { project: 'demo', title: 'Check', prompt: 'Check' },
    { by: 'test' }
  );
  const lease = await queue.lease({ nodeId: 'n1' });
  const failed = await queue.fail(job.id, String(lease?.leaseToken), {
    error,
    gateFailureSummary: summary,
    retryable: false,
  });
  assert.equal(failed.state, 'failed');
  assert.equal(failed.metadata.gateFailureSummary, summary);
  assert.equal(
    t.eventsOf('job.failed').at(-1)?.data.gateFailureSummary,
    summary
  );
  return failed;
}

it('masks multiline secrets before selecting gate evidence for events and chat', async () => {
  await using t = await createTestServices();
  await createProject(t.services);
  for (const printed of [
    'Authorization:\n  hiddenValue\nerror text\nlast line',
    '-----BEGIN PRIVATE KEY-----\nhiddenValue\n-----END PRIVATE KEY-----\nlast line',
    'ℹ fail 1\n✖ failing tests:\n-----BEGIN PRIVATE KEY-----\n✖ hiddenValue (1ms)\n-----END PRIVATE KEY-----',
  ]) {
    const { error, summary, prompt } = await runCheck(printed);
    assert.ok(summary);
    assert.doesNotMatch(error + prompt + summary, /hiddenValue/);
    const failed = await settleCheck(t, error, summary);
    const chat = await gateFailureInChat(t.services, failed, failed.id);
    assert.ok(chat?.includes(summary));
    assert.doesNotMatch(
      JSON.stringify(t.eventsOf('job.failed')),
      /hiddenValue/
    );
  }
});

for (const driver of DRIVERS) {
  it(`settles gate evidence cut inside an emoji (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    await createProject(t.services);
    // The retained output has room for 1705 code units, including half the emoji.
    const suffix = 'b'.repeat(1704);
    const { stored, summary } = await runCheck(
      `${'x'.repeat(10000)}\nFAIL foo\n${'x'.repeat(38000)}\n😀${suffix}`
    );
    assert.ok(summary);
    await settleCheck(t, stored, summary);
    assert.ok(stored.isWellFormed());
    assert.ok(stored.endsWith(`(cut, 31064 characters before) … ${suffix}`));
  });

  it(`settles gate summaries at an emoji boundary (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    await createProject(t.services);
    const prefix = 'a'.repeat(159);
    const line = `${prefix}😀`;
    for (const summary of [
      summarizeGateFailure([line], '1', ''),
      summarizeGateFailure(['check'], line, ''),
      summarizeGateFailure(
        ['check'],
        '1',
        `ℹ fail 1\n✖ failing tests:\n✖ ${line} (1ms)`
      ),
      summarizeGateFailure(['check'], '1', `not ok 1 - ${line}\n...\n# fail 1`),
      summarizeGateFailure(['check'], '1', line),
    ]) {
      assert.ok(summary.includes(prefix));
      assert.ok(summary.isWellFormed());
      assert.doesNotMatch(summary, /😀|�/);
      await settleCheck(t, GATE_FAILURE_PREFIX, summary);
    }
  });
}

/** @param {string} report - First reply
 * @param {string} sessionId - Session from the provider
 * @param {string} reply - Next reply
 * @returns {Promise<{turns:number,text:string}>} */
async function review(report, sessionId, reply) {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'vsp-report-'));
  const collector = createOutputCollector(line => JSON.parse(line));
  const spec = {
    timeoutMs: 20000,
    review: { resumeArgs: ['resume', 'VESPIARY_RESUME_SESSION'] },
  };
  const run = { spec, files: { dir: dir.path } };
  let turns = 0;
  using supervisor = createSupervisor({
    cancelGraceMs: 1000,
    stopFile: join(dir.path, 'stop'),
  });
  await finishGate(
    /** @type {any} */ (run),
    supervisor,
    /** @type {any} */ ({ collector }),
    async (launch, controls, { stdin }) => {
      turns++;
      if (turns === 2) {
        assert.ok(stdin);
        const prompt = await stdin.readFile('utf8');
        assert.match(prompt, /only that fenced block/);
        assert.doesNotMatch(prompt, /bad|dismissed/);
        assert.deepEqual(launch.spec.args, ['resume', sessionId]);
        assert.equal(launch.spec.review, spec.review);
        assert.ok(launch.spec.timeoutMs <= spec.timeoutMs);
        assert.equal(controls, supervisor);
      }
      const text = turns === 1 ? report : reply;
      collector.push(
        Buffer.from(`${JSON.stringify({ type: 'result', sessionId, text })}\n`)
      );
      return DONE;
    }
  );
  return { turns, text: collector.result().finalText };
}

describe('review report correction', () => {
  const opening = '```vespiary-review\n';
  const suffix = '\n```';
  const prose = 'B1 dismissed: the caller checks the value.\n';
  const invalid = `${prose}${opening}{bad}${suffix}`;
  const incomplete = `${opening}{"status":"incomplete"}${suffix}`;
  const item = finding();
  const triage = reviewBlock('vespiary-triage', {
    status: 'complete',
    answers: [{ id: item.id, ship: false }],
  });

  for (const [name, original, changed] of [
    ['review findings', reviewReport(head, [item]), reviewReport(head, [])],
    [
      'review status fields',
      incomplete,
      incomplete.replace('incomplete', 'complete'),
    ],
    ['triage rulings', triage, triage.replace('false', 'true')],
  ]) {
    it(`only repairs a missing brace when ${name} are preserved`, async () => {
      const tag = original.indexOf('```vespiary-');
      const valid = original.slice(tag);
      const broken = prose + valid.replace(`}${suffix}`, suffix);
      const fixed = await review(broken, 'session', valid);
      assert.deepEqual(fixed, { turns: 2, text: prose + valid });

      const changedBlock = changed.slice(changed.indexOf('```vespiary-'));
      const rejected = await review(broken, 'session', changedBlock);
      assert.deepEqual(rejected, { turns: 2, text: broken });

      if (name === 'review findings') {
        assert.deepEqual(parseFindings(fixed.text, head, paths), [item]);
        assert.equal(parseFindings(fixed.text, head, ['another']), undefined);
        assert.equal(parseFindings(rejected.text, head, paths), undefined);
      }
    });
  }

  it('leaves unverifiable syntax and unsafe sessions alone', async () => {
    const broken = incomplete.replace(`}${suffix}`, suffix);
    for (const [report, session] of [
      [incomplete, 'ok'],
      [invalid, 'ok'],
      [`I could not review the code.\n${broken}`, 'ok'],
      [broken, '--last'],
      [broken, ''],
      ['No block', 'ok'],
    ]) {
      const result = await review(report, session, incomplete);
      assert.deepEqual(result, { turns: 1, text: report });
    }
  });
});
