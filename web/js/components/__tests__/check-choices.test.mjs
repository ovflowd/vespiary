import assert from 'node:assert/strict';
import { it } from 'node:test';

import { wordsOf } from '../../lib/html.mjs';
import { CheckChoiceList, Wrongs } from '../check-choices.mjs';

/** @import { CheckChoices, CheckRunsWhen } from '../../check-types.d.ts' */

/** @param {CheckRunsWhen[]} runs - One check for each
 * @param {boolean} [stopped] - Whether the queue runs everything again
 * @returns {string} What the page says beside the rows */
const says = (runs, stopped = false) =>
  wordsOf(
    CheckChoiceList({
      choices: /** @type {CheckChoices} */ ({
        mode: runs.some(run => run !== 'always') ? 'needed' : 'everything',
        chosen: true,
        unreadable: false,
        queue: true,
        reviewer: true,
        stopped,
        record: { held: 0, tried: 0 },
        steps: runs.map((run, i) => ({
          id: `${i}`,
          name: `check ${i}`,
          command: `check ${i}`,
          run,
          alone: false,
          skipped: 0,
          wrong: 0,
        })),
      }),
      onChange: () => {},
    })
  );

it('does not claim to know which files a check covers', () => {
  const text = says(['when-it-matters', 'after-landing', 'after-landing']);

  assert.match(text, /1 of 3 checks can be left out when the reviewer judges/);
  assert.match(text, /2 of 3 checks can wait until after landing\. Nobody/);
  assert.match(text, /does not know which files a check covers/);
  assert.match(text, /without anybody judging the change/);
  assert.doesNotMatch(text, /touches its files|failed lately/);
});

it('says nothing about leaving out where every check runs', () => {
  const text = says(['always', 'always']);

  assert.match(text, /Every check runs before work lands/);
  assert.doesNotMatch(text, /left out|which files/);
});

it('says that turning one check up also ends a stop', () => {
  assert.match(
    says(['when-it-matters'], true),
    /also one that turns a check up: the other checks can then be left out/
  );
});

it('puts a question above the choices', () => {
  const list = CheckChoiceList({
    choices: /** @type {CheckChoices} */ ({
      mode: 'everything',
      queue: true,
      reviewer: true,
      record: { held: 0, tried: 0 },
      steps: [
        { id: 'a', name: 'e2e', command: 'e2e', run: 'always', skipped: 0 },
      ],
      suggested: [{ id: 'a', name: 'e2e', minutes: 11, held: 14 }],
    }),
    onChange: () => {},
  });
  const [questions] = /** @type {any} */ (list).props.children;

  assert.match(
    wordsOf(questions.type(questions.props)),
    /e2e takes about 11 min\. In 14 of 14 changes/
  );
});

it('says of each failure of a left-out check what came of it', () => {
  const text = wordsOf(
    Wrongs({
      wrongs: [
        {
          check: 'lint',
          at: 0,
          entry: 'j_1',
          commit: 'abc1234def',
          landed: true,
          repair: 'running',
        },
        { check: 'e2e', at: 0, commit: '9999999aaa', landed: false },
      ],
    })
  );

  assert.match(text, /lint · .+ · abc1234 · repair running/);
  assert.match(text, /e2e · .+ · 9999999 · caught before landing/);
});
