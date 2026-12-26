import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  array,
  assert as check,
  constantFrom,
  oneof,
  property,
  record,
  string,
  tuple,
} from 'fast-check';

import { scrubApproval } from '#services/approval-input.mjs';

import { displayCommand } from '../call-text.mjs';
import { loadGateConfig } from '../gate-config.mjs';
import { classifyBash, maskSecrets } from '../gate-rules.mjs';
import { evaluateGate } from '../gate.mjs';
import { splitSegments } from '../segments.mjs';

/** @import { Arbitrary } from 'fast-check' */
/** @import { GateRules } from '../types.d.ts' */

/** @type {GateRules} */
const RULES = {
  enabled: true,
  extraAsk: [],
  extraDeny: [],
  protectedPaths: ['/var/lib/vespiary/master.key'],
  protectedEditPaths: ['/var/lib/vespiary/config.yaml'],
};

const SEPARATORS = new Set([';', '&&', '||', '|', '\n']);

const DENIED = [
  'gh auth token',
  'cat /var/lib/vespiary-signer/key',
  'cat /var/lib/vespiary/master.key',
  'echo $GH_TOKEN',
  'env',
];

const ASKED = [
  'gh repo delete ORG/x --yes',
  'gh api -X DELETE repos/o/r',
  'gh secret set FOO --body x',
];

const TOKEN_PREFIXES = [
  'ghp_',
  'gho_',
  'github_pat_',
  'sk-ant-api03-',
  'sk-proj-',
  'xai-',
  'vsp_',
  'glpat-',
  'xoxb-',
  'AKIA',
];

/** What masking hides text after. */
const SECRETIVE = [
  'token=',
  'my-key: ',
  'authorization: ',
  ' basic ',
  ' bearer ',
  'https://x.example/a?b=',
];

/**
 * Shell-looking text, separators and quotes included, more often than chance.
 *
 * @param {boolean} quotes - Whether quotes and backslashes may appear, which
 * can turn what follows into a mere argument
 * @returns {Arbitrary<string>} The text
 */
const shellText = quotes =>
  string({
    unit: oneof(
      constantFrom(
        ';',
        '&',
        '|',
        '\n',
        ' ',
        '$',
        '(',
        ')',
        ...(quotes ? ["'", '"', '\\'] : [])
      ),
      string({ minLength: 1, maxLength: 3 })
    ),
    maxLength: 40,
  });

/**
 * @param {string} text - Generated text
 * @returns {boolean} Whether it has no quote or backslash
 */
const unquoted = text => !/['"\\]/.test(text);

/** Commands that read or print and change nothing. */
const harmless = constantFrom(
  'ls -la',
  'git status',
  'echo done',
  'cat README.md',
  'grep -rn x src',
  'true'
);

const separator = constantFrom('; ', ' && ', ' || ', ' | ', '\n');

describe('the gate, for any input', () => {
  it('splits a command into segments that join back to it, with only separators between them', async () => {
    await check(
      property(shellText(true), cmd => {
        const parts = splitSegments(cmd);

        assert.equal(parts.join(''), cmd);
        assert.equal(parts.length % 2, 1);

        for (const [index, part] of parts.entries()) {
          if (index % 2 === 1) {
            assert.ok(
              SEPARATORS.has(part),
              `separator ${JSON.stringify(part)}`
            );
          }
        }
      })
    );
  });

  it('still denies a denied command whatever unquoted text comes before or after it', async () => {
    await check(
      property(
        record({
          before: shellText(false).filter(unquoted),
          open: separator,
          denied: constantFrom(...DENIED),
          close: separator,
          after: shellText(false).filter(unquoted),
        }),
        ({ before, open, denied, close, after }) => {
          const verdict = classifyBash(
            `${before}${open}${denied}${close}${after}`,
            RULES
          );

          assert.equal(verdict?.decision, 'deny');
        }
      )
    );
  });

  it('never lets harmless commands around an asked one turn the ask into an allow', async () => {
    await check(
      property(
        array(tuple(harmless, separator), { maxLength: 3 }),
        constantFrom(...ASKED),
        separator,
        harmless,
        (around, asked, close, after) => {
          const before = around.map(([cmd, sep]) => `${cmd}${sep}`).join('');
          const verdict = classifyBash(
            `${before}${asked}${close}${after}`,
            RULES
          );

          assert.ok(verdict, 'no verdict');
        }
      )
    );
  });

  it('masks every token it is given, wherever it sits, and never makes the text longer', async () => {
    await check(
      property(
        string({ maxLength: 20 }),
        constantFrom(...TOKEN_PREFIXES),
        string({
          unit: constantFrom(
            ...'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-'
          ),
          minLength: 6,
          maxLength: 60,
        }),
        string({ maxLength: 20 }),
        (before, prefix, secret, after) => {
          const text = `${before} ${prefix}${secret} ${after}`;
          const masked = maskSecrets(text);

          assert.ok(masked.includes(`${prefix}***`), masked);
          assert.ok(!masked.includes(`${prefix}${secret}`), masked);
          assert.ok(masked.length <= text.length, masked);
        }
      )
    );
  });

  it('asks only for what the server then shows whole', async () => {
    const config = await loadGateConfig({ file: '/nowhere/gate.json' });
    await check(
      property(
        array(
          oneof(
            shellText(true),
            constantFrom(...SECRETIVE),
            tuple(constantFrom(...TOKEN_PREFIXES), shellText(true)).map(
              ([prefix, rest]) => `${prefix}abcdef${rest}`
            )
          ),
          { maxLength: 4 }
        ),
        async parts => {
          const command = `git push --force origin x; ${parts.join('')}`;
          /** @type {any[]} */
          const asked = [];
          const result = await evaluateGate({
            input: { tool_name: 'Bash', tool_input: { command } },
            config,
            scope: 'job',
            env: { VESPIARY_URL: 'http://127.0.0.1:1', VESPIARY_TOKEN: 'x' },
            fetch: async (_url, init) => {
              asked.push(JSON.parse(String(init?.body)));
              return Response.json({ ref: 'K7Q2', state: 'approved' });
            },
          });

          assert.equal(result.decision, asked.length ? 'allow' : 'deny');
          for (const approval of asked) {
            scrubApproval(approval);
            assert.equal(approval.detail.command, displayCommand(command));
          }
        }
      )
    );
  });
});
