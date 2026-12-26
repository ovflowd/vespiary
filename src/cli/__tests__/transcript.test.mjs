import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { it } from 'node:test';

import { scrubText as scrubDiagnostic } from '#core/scrub.mjs';
import { scrubText } from '#services/logs/redaction.mjs';
import { assertLinear } from '#test/scaling.mjs';
import { awaitsCredential, redactText } from '#web/lib/redact.mjs';
import { transcriptRows } from '#web/lib/transcript.mjs';

import { prettyLogs } from '../transcript.mjs';

const codex = readFileSync(
  new URL('../../__tests__/fixtures/codex-output.jsonl', import.meta.url),
  'utf8'
);
const claude = readFileSync(
  new URL('../../__tests__/fixtures/claude-output.jsonl', import.meta.url),
  'utf8'
);

it('updates a running command across chunks and strips terminal controls', () => {
  const feed = transcriptRows('codex');
  const cut = codex.indexOf('100%');
  const initial = feed(codex.slice(0, cut));
  assert.equal(initial[1].status, 'Running');
  const rows = feed(codex.slice(cut).trimEnd(), true);
  assert.deepEqual(
    rows.map(row => row.text),
    ['Check the build.', 'npm test', 'update app.js', 'Fixed **app.js**.']
  );
  assert.equal(rows[1].output, '100%\nfailed\n');
  assert.equal(rows[1].failed, true);
  assert.equal(rows[1].duration, 42);
});
it('matches Claude results by tool id and omits the repeated final answer', () => {
  const rows = transcriptRows('claude')(claude, true);
  assert.deepEqual(
    rows.map(row => row.text),
    ['Check files.', 'Running checks.', 'ls', 'Edit app.js', 'Done.']
  );
  assert.equal(rows[2].output, 'app.js\n');
  assert.equal(rows[2].status, 'Completed');
});
it('prints each command once while following byte-sized chunks', () => {
  let output = '';
  const write = prettyLogs('codex', text => {
    output += text;
  });
  for (const char of codex) {
    write(char);
  }
  assert.equal(
    output,
    'Reasoning: Check the build.\n$ npm test\n100%\nfailed\n[exit 1 · 42 ms]\nupdate app.js\nFixed **app.js**.\n'
  );
});
it('keeps plain lines and bounds the live tail', () => {
  const feed = transcriptRows('other', 10);
  assert.equal(feed('first\nsecond\n')[0].text, 'second');
  assert.equal(feed('{"x":1}', true)[0].text, '{"x":1}');
});

it('recognizes Claude Bash errors without inferring an exit code for successful calls', () => {
  const failed = claude.replace(
    '"content":"app.js\\n","is_error":false',
    '"content":"Exit code 2\\nmissing","is_error":true'
  );
  const rows = transcriptRows('claude')(failed, true);
  assert.equal(rows[2].status, 'exit 2');
  assert.equal(rows[2].failed, true);
});

it('keeps processing after malformed output and resolves a tool only once', () => {
  const feed = transcriptRows('codex');
  const item = {
    id: 'tool',
    type: 'mcp_tool_call',
    server: 'files',
    tool: 'read',
    arguments: { path: 'app.js' },
  };
  const rows = feed(
    [
      'plain banner',
      JSON.stringify({
        type: 'item.completed',
        item: { ...item, server: { toString: null } },
      }),
      JSON.stringify({ type: 'item.started', item }),
      JSON.stringify({ type: 'item.completed', item }),
    ].join('\n'),
    true
  );
  assert.deepEqual(
    rows.map(row => row.text),
    ['plain banner', 'files.read app.js']
  );
});

it('redacts decoded fields after terminal cleanup without clipping', () => {
  const secret = 'Be\x1b[31marer hidden123';
  const text = `${'x'.repeat(500)} ${secret}`;
  const input = `${[
    {
      type: 'assistant',
      message: {
        content: [
          { type: 'text', text },
          { type: 'thinking', thinking: secret },
          { type: 'tool_use', name: 'Read', input: { file_path: secret } },
          {
            type: 'tool_use',
            name: 'Bash',
            id: 'a',
            input: { command: secret },
          },
        ],
      },
    },
    {
      type: 'user',
      message: {
        content: [{ type: 'tool_result', tool_use_id: 'a', content: secret }],
      },
    },
    { type: 'error', message: secret },
  ]
    .map(event => JSON.stringify(event))
    .join('\n')}\n${secret}`;
  const rows = transcriptRows('claude')(input, true);
  let output = '';
  prettyLogs('claude', chunk => {
    output += chunk;
  })(input, true);
  for (const rendered of [JSON.stringify(rows), output]) {
    assert.ok(!rendered.includes('hidden123'));
    assert.equal(rendered.split('[redacted]').length, 8);
    assert.ok(rendered.includes('x'.repeat(500)));
  }
});

/**
 * Exercise both transcript renderers on repeated control sequences.
 *
 * @param {number} scale - Input size multiplier
 */
const scanControls = scale => {
  const input = `before\x1b]title\x1b\\after\x9b31m\x1b[12\nvisible${'\x9d'.repeat(
    100_000 * scale
  )}hidden\nend`;

  const rows = transcriptRows('codex')(input, true);
  let output = '';
  prettyLogs('codex', chunk => {
    output += chunk;
  })(input, true);
  for (const prefix of ['a-', 'http://x', 'eyJ-', 'token']) {
    const plain = prefix.repeat(10_000 * scale);
    assert.equal(transcriptRows('claude')(plain, true)[0].text, plain);
  }

  assert.deepEqual(
    rows.map(row => row.text),
    ['beforeafter', 'visible', 'end']
  );
  assert.equal(output, 'beforeafter\nvisible\nend\n');
};

it('scans unterminated and repeated OSC and CSI controls in linear time', () => {
  assertLinear(
    () => scanControls(1),
    () => scanControls(3),
    'terminal controls',
    8
  );
});
it('keeps failures even for empty or repeated final answers', () => {
  const rows = transcriptRows('claude')(
    [
      { type: 'result', result: 'again' },
      { type: 'result', result: 'again', is_error: true },
      { type: 'result', subtype: 'error_max_turns', result: '' },
    ]
      .map(event => JSON.stringify(event))
      .join('\n'),
    true
  );
  assert.deepEqual(
    rows.map(row => row.text),
    ['again', 'Failed: again', 'Failed: error_max_turns']
  );
  assert.equal(
    transcriptRows('codex')('{"type":"turn.failed"}', true)[0].failed,
    true
  );
});
for (const provider of ['claude', 'codex']) {
  for (const order of [
    ['build', 'test'],
    ['test', 'build'],
  ]) {
    it(`links ${provider} parallel results finishing ${order.join(' then ')}`, () => {
      let output = '';
      const feed = prettyLogs(provider, text => {
        output += text;
      });
      for (const id of ['build', 'test']) {
        feed(
          `${JSON.stringify(
            provider === 'claude'
              ? {
                  type: 'assistant',
                  message: {
                    content: [
                      {
                        type: 'tool_use',
                        name: 'Bash',
                        id,
                        input: { command: id },
                      },
                    ],
                  },
                }
              : {
                  type: 'item.started',
                  item: { type: 'command_execution', id, command: id },
                }
          )}\n`
        );
      }
      for (const id of order) {
        const code = Number(id === 'build');
        feed(
          `${JSON.stringify(
            provider === 'claude'
              ? {
                  type: 'user',
                  message: {
                    content: [{ type: 'tool_result', tool_use_id: id }],
                  },
                  tool_use_result: { exitCode: code },
                }
              : {
                  type: 'item.completed',
                  item: { type: 'command_execution', id, exit_code: code },
                }
          )}\n`
        );
        assert.ok(output.endsWith(`$ ${id}\n[exit ${code}]\n`));
      }
    });
  }
}

// Frozen logger rules from b0aa5f2, before clipping.
/** A URL's `user:password@`, and its query and fragment. */
const URL_USERINFO = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi;
const URL_QUERY = /\b([a-z][a-z0-9+.-]*:\/\/[^\s?#]+)[?#]\S*/gi;
const BEARER = /\b(bearer|basic)\s+[\w.~+/=-]+/gi;

/** `token <value>`, as GitHub's authorization header has it. */
const TOKEN_HEADER = /\b(token)\s+(?=[\w.~+/=-]*\d)[\w.~+/=-]{8,}/gi;

/** `NAME=value` where the name looks like a credential's. */
const SECRET_ASSIGNMENT =
  /\b(\w*(?:token|secret|key|password|passwd|credential)\w*)=[^\s&;,]+/gi;

/** A Telegram bot token in a URL path. */
const TELEGRAM_BOT = /\/bot\d+:[\w-]+/g;

/** Token formats known by their prefix: GitHub, Anthropic, OpenAI, Slack, JWTs. */
const KNOWN_TOKENS =
  /\b(?:(?:gh[pousr]_|github_pat_)\w+|sk-[\w-]{16,}|xox[abposr]-[\w-]+|xapp-[\w-]+|eyJ[\w-]+\.[\w-]+\.[\w-]+)/g;
/**
 * @param {string} text
 * @returns {string}
 */
const legacy = text =>
  text
    .replaceAll(URL_USERINFO, '$1')
    .replaceAll(URL_QUERY, '$1')
    .replaceAll(TELEGRAM_BOT, '/bot[redacted]')
    .replaceAll(KNOWN_TOKENS, '[redacted]')
    .replaceAll(BEARER, '$1 [redacted]')
    .replaceAll(TOKEN_HEADER, '$1 [redacted]')
    .replaceAll(SECRET_ASSIGNMENT, '$1=[redacted]');

it('keeps the b0aa5f2 logger masks and surrounding text', () => {
  for (const input of [
    '://host?q=123 ://user@host just words',
    'https://user:pass@host/path?q=123#fragment ssh+git://host#tag',
    '/bot1234:abc_def Bearer opaque123 Basic abc== token gh123456',
    'PASSWORD=hidden api_key=test credential=abc',
    'ghp_abc github_pat_abc xoxb-abc xapp-abc eyJabc.def.ghi',
    'eyJabc-sk-1234567890123456',
  ]) {
    assert.equal(redactText(input), legacy(input));
    assert.equal(scrubText(input), scrubDiagnostic(legacy(input)));
  }
});

it('extends the legacy assignment mask through punctuation up to whitespace', () => {
  const input = 'PASSWORD=hidden; api_key=test,credential=abc&keep';
  assert.equal(
    legacy(input),
    'PASSWORD=[redacted]; api_key=[redacted],credential=[redacted]&keep'
  );
  assert.equal(redactText(input), 'PASSWORD=[redacted] api_key=[redacted]');
});

it('unions overlapping known token and JWT spans', () => {
  const input = 'sk-123456789012-eyJabc.def.ghi';
  assert.equal(legacy(input), '[redacted].def.ghi');
  assert.equal(redactText(input), '[redacted]');
});

it('masks quoted assignments and split authorization in both fallback renderers', () => {
  const feed = transcriptRows('codex');
  let output = '';
  const write = prettyLogs('codex', text => {
    output += text;
  });
  const first = 'PASSWORD="my private pass"\nAuthorization: Bearer\n';
  feed(first);
  write(first);
  const last =
    "\n opaque123\nSECRET='more private data'\nsk-123456789012-eyJabc.def.ghi";
  write(last, true);
  const rows = feed(last, true);
  // Diagnostics suppress the entire tail after a potentially folded header.
  assert.equal(
    scrubText(first + last),
    'PASSWORD=[redacted]\nAuthorization: [redacted]'
  );
  for (const text of [output, JSON.stringify(rows)]) {
    assert.doesNotMatch(text, /private|Bearer|opaque123|sk-123/);
    assert.equal(text.match(/\[redacted\]/gu)?.length, 5);
  }
});

/**
 * @param {string} input
 * @returns {string[]}
 */
const renderAll = input => {
  let cli = '';
  prettyLogs('codex', chunk => {
    cli += chunk;
  })(input, true);
  const rows = transcriptRows('codex')(input, true);
  return [scrubText(input), cli, JSON.stringify(rows)];
};

it('masks complete diagnostic tokens before rewriting embedded prefixes', () => {
  for (const token of [
    'ghp_abc-private',
    'glpat-ghp_abc-private',
    'hf_private',
    'pplx-private0123456789',
  ]) {
    assert.equal(scrubDiagnostic(token), '[redacted]');
    for (const output of renderAll(token)) {
      assert.doesNotMatch(output, /private/u);
      assert.ok(output.includes('[redacted]'));
    }
  }
});

it('masks escaped quotes, URL tails and unterminated values before rewriting', () => {
  for (const line of [
    "PASSWORD='my \\'private pass'",
    'PASSWORD="my private pass https://host?q=123"',
    'PASSWORD="my \\"private pass"',
    "PASSWORD='my private pass",
    'PASSWORD="my private pass\\',
    'gh\x1b[31mp_private\x1b[0m',
  ]) {
    for (const output of renderAll(`${line}\r\nvisible`)) {
      assert.doesNotMatch(output, /private|pass|host/);
      assert.match(output, /\[redacted\].*visible/su);
    }
  }
});

it('hides seeded random secrets across quoting styles and terminal controls', () => {
  let seed = 42;
  const random = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed.toString(36);
  };
  for (let i = 0; i < 64; i++) {
    for (const quote of ['', "'", '"']) {
      const secret = random() + random();
      const escape = quote ? `start \\${quote} &; , ` : '';
      const url = `https://host?q=${random()}`;
      const value = i % 2 ? `${url}\x1b[0m${secret}` : `${secret}\x1b[0m${url}`;
      const line = `API_\x1b[32mKEY=${quote}${escape}${value}${quote}\r\nvisible`;
      for (const output of renderAll(line)) {
        assert.ok(!output.includes(secret));
        assert.match(output, /API_KEY=\[redacted\].*visible/su);
      }
    }
  }
});

it('marks each character once across nested assignments and escaped quotes', t => {
  const fragment = ' TOKEN=\\"';
  // Count the spans written by the real scanner. Repainting the entire
  // remaining suffix for every TOKEN would give the same redacted output.
  const fill = t.mock.method(Uint8Array.prototype, 'fill');
  for (const count of [1024, 4096]) {
    const value = `"${fragment.repeat(count)}private`;
    const input = `PASSWORD=${value}`;
    assert.equal(redactText(input), 'PASSWORD=[redacted]');
    let writes = 0;
    for (const call of fill.mock.calls) {
      const [, start = 0, end = input.length] = call.arguments;
      writes += end - start;
    }
    assert.equal(writes, value.length);
    fill.mock.resetCalls();
  }
  fill.mock.restore();

  assert.equal(
    redactText(`PASSWORD="${fragment.repeat(262_144)}private`),
    'PASSWORD=[redacted]'
  );
});

it('marks each character once across headers after escaped quotes', t => {
  const fill = t.mock.method(Uint8Array.prototype, 'fill');
  const header = '\\"Cookie:';
  assert.equal(redactText(header.repeat(1024)), `${header}[redacted]`);
  let writes = 0;
  for (const call of fill.mock.calls) {
    const [, start = 0, end = 0] = call.arguments;
    writes += end - start;
  }
  assert.equal(writes, header.length * 1023);
});

/** @param {string} text - One line */
const maskLine = text => {
  redactText(text);
  redactText(text, { pane: true });
  awaitsCredential(text);
};

for (const [label, header, end, word] of [
  ['escaped quotes', '\\"Cookie:', '', ''],
  ['both quotes', `\\"Cookie:\\'Authorization:`, '', ''],
  ['headers before one long word', 'Cookie:', '; ', 'x'.repeat(7)],
  ['headers in one word', 'Authorization:', ' end', ''],
]) {
  it(`masks one very long line of ${label} in linear time`, () => {
    const [small, large] = [3000, 12_000].map(
      size => header.repeat(size) + end + word.repeat(size)
    );
    assertLinear(
      () => maskLine(small),
      () => maskLine(large),
      label,
      8
    );
  });
}

it('ends each header at its own quote or cookie pair', () => {
  for (const [input, expected] of [
    [
      `"Cookie: a=b; c=d" 'Cookie: e=f; g=h' end`,
      `"Cookie: [redacted]" 'Cookie: [redacted]' end`,
    ],
    [`"Cookie: a; token=b c" end`, `"Cookie: [redacted]" end`],
    [`'Cookie: a'Cookie: b c' end`, `'Cookie: [redacted] [redacted]' end`],
    [`\\"Cookie: a; \\'Cookie: b" c' end`, `\\"Cookie: [redacted]' end`],
    [`{"Cookie": "a b"} end`, `{"Cookie": [redacted] end`],
    ['token=Cookie:; a=b end', 'token=[redacted] end'],
    [
      'Cookie: a=1; b=2\nCookie: c=3; d=4 end',
      'Cookie: [redacted]\nCookie: [redacted] end',
    ],
  ]) {
    assert.equal(redactText(input), expected);
  }
});

it('expects a credential on the next line only after an unfinished header', () => {
  for (const [line, expected] of /** @type {const} */ ([
    ['Authorization: a:b ', true],
    ['Bearer', true],
    ['Basic', true],
    ['Authorization: a b', false],
    ['Authorization:', false],
    ['Bearer a', false],
    ['_Basic', false],
    ['Authorization: a\rb', false],
  ])) {
    assert.equal(awaitsCredential(line), expected, line);
  }
});

it('expects no credential after a word too long for the regexp stack', () => {
  const word = '\u{5b57}'.repeat(10_000_000);
  assert.equal(awaitsCredential(`Basic ${word}`), false);
});

it('masks assignment schemes and credentials together in all renderers', () => {
  for (const input of [
    'TOKEN=Bearer opaque123',
    'API_KEY=Basic YWJjZA==',
    'SECRET=token opaque123',
    'KEY = Digest opaque123',
    'TOKEN=Be\x1b[31marer\r\n opaque123',
  ]) {
    for (const output of renderAll(input)) {
      assert.match(output, /=\s*\[redacted\]/u);
      assert.doesNotMatch(
        output,
        /Bearer|Basic|token|Digest|opaque123|YWJjZA/u
      );
    }
  }
});

it('removes userinfo through the last authority @ in all renderers', () => {
  for (const user of [
    'alice:private;token=abc',
    'alice:p@ss:private;token=abc',
  ]) {
    for (const output of renderAll(`https://${user}@host/path`)) {
      assert.ok(output.includes('https://host/path'));
      assert.doesNotMatch(output, /alice|private|abc/u);
    }
  }
});

it('retains the assignment across quoted CR in all renderers', () => {
  for (const output of renderAll('PASSWORD="my\rprivate pass"')) {
    assert.ok(output.includes('PASSWORD=[redacted]'));
    assert.doesNotMatch(output, /my|private|pass/u);
  }
});

it('never exposes a legacy-masked or planted secret (seed 0xb0aa5f2)', () => {
  for (const input of [
    'Authorization: token\r\n opaque123',
    'Authorization: Digest\n username="opaque123", more=opaque123',
    'Authorization: Negotiate\nopaque123',
    'Authorization: Custom-v2\n opaque123',
  ]) {
    for (const output of renderAll(input)) {
      assert.doesNotMatch(output, /opaque123/u);
    }
  }
  let seed = 0xb0aa5f2;
  const random = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed;
  };
  for (let i = 0; i < 256; i++) {
    const secrets = Array.from(
      { length: 18 },
      () => `s9${random().toString(36)}${random().toString(36)}`
    );
    const scheme = ['Bearer', 'Basic', 'token', 'Digest'][random() >>> 30];
    const parts = [
      `https://host?auth=Basic Bearer ${secrets[15]}`,
      `https://host?q=Bearer Basic ${secrets[16]}==`,
      `Basic Bearer Basic ${secrets[17]}`,
      `TOKEN=${secrets[0]}`,
      `SECRET='start \\' ${secrets[1]}'`,
      `PASSWORD="before\r${secrets[2]}"`,
      `Authorization: ${scheme} ${secrets[3]}`,
      `API_KEY=${scheme} ${secrets[4]}`,
      `https://a:b@c;token=${secrets[5]}@host/path?q=${secrets[6]}`,
      `API_\x1b[32mKEY = ${secrets[7]}`,
      `{"password": "${secrets[8]}"}`,
      `password: ${secrets[9]}`,
      `gh\x1b[31mp_${secrets[10]}`,
      `/bot123:${secrets[11]}`,
      `eyJabc.${secrets[12]}.def`,
      `https://user:${secrets[14]}?part@host/path`,
      `TOKEN="unterminated ${secrets[13]}`,
    ];
    for (let j = parts.length - 1; j > 0; j--) {
      const k = random() % (j + 1);
      [parts[j], parts[k]] = [parts[k], parts[j]];
    }
    const input = parts.join(random() >>> 31 ? '\r\n' : '\n');
    const before = legacy(input);
    for (const output of renderAll(input)) {
      for (const secret of secrets) {
        if (!before.includes(secret)) {
          assert.ok(
            !output.includes(secret),
            `legacy regression at iteration ${i}`
          );
        }
        assert.ok(!output.includes(secret), `secret exposed at iteration ${i}`);
      }
    }
  }
});
