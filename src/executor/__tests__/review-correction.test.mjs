import assert from 'node:assert/strict';
import { mkdtempDisposable } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';

import { finding, head, paths, report } from '#test/review.mjs';

import { finishGate } from '../run-gate.mjs';

const valid = report(head, [finding()]);
const wrong = valid.replace('vespiary-review', 'json');
for (const [name, first, second, turns, ok] of /** @type {const} */ ([
  ['wrong tag', wrong, valid, 2, true],
  ['missing closing fence', valid.slice(0, -4), valid, 2, true],
  ['dropped blocker', wrong, report(head, []), 2, false],
  ['still malformed', wrong, wrong, 2, false],
  ['incomplete', wrong.replace('"complete"', '"incomplete"'), valid, 1, true],
  ['decline', `I cannot review this.\n${wrong}`, valid, 1, true],
  ['missing inspection', wrong.replace(paths[0], 'other'), valid, 1, true],
  ['already valid', valid, valid, 1, true],
])) {
  it(`corrects only presentation in the same session once: ${name}`, async () => {
    await using dir = await mkdtempDisposable(
      join(tmpdir(), 'vsp-correction-')
    );
    const review = {
      commit: head,
      files: paths,
      resumeArgs: ['resume', 'VESPIARY_RESUME_SESSION'],
    };
    const run = { spec: { review }, files: { scratch: dir.path }, mode: 0o600 };
    let count = 0;
    const collector = {
      resetTurn() {},
      result: () => ({
        sessionId: 'session',
        finalText: count === 1 ? first : second,
      }),
    };
    const { exit } = await finishGate(
      /** @type {any} */ (run),
      /** @type {any} */ ({ reason: 'exit' }),
      /** @type {any} */ ({ collector }),
      async ({ spec }, _, { stdin }) => {
        if (count++) {
          assert.deepEqual(spec.args, ['resume', 'session']);
          assert.ok(stdin);
          const prompt = await stdin.readFile('utf8');
          assert.match(prompt, /preserve/i);
        }
        return { code: 0, signal: null, spawnError: null };
      }
    );
    assert.equal(count, turns);
    assert.equal(exit.code === 0, ok);
  });
}
