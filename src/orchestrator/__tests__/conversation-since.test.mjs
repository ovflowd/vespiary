import assert from 'node:assert/strict';
import { it } from 'node:test';

import { oldest } from '../conversation-since.mjs';
import { HeadlessConsole } from '../headless-console.mjs';

it('takes the first of the conversations, unknown if one is', () => {
  assert.equal(oldest({ since: 5 }, { since: 3 }), 3);
  for (const records of [[], [undefined], [{ since: 5 }, {}], [null]]) {
    assert.equal(oldest(...records), undefined);
  }
});

it('says when the conversation of the text it shows began', () => {
  const shown = new HeadlessConsole();
  assert.equal(shown.since, undefined);
  assert.equal(shown.empty, true);

  shown.began(20);
  shown.follow(() => 'first');
  shown.text();
  shown.keep('first');
  assert.equal(shown.since, 20);
  assert.equal(shown.empty, false);

  // A turn of an older conversation runs, and has said nothing yet.
  shown.began(10);
  shown.follow(() => '');
  assert.equal(shown.since, 10);
  shown.keep('');
  assert.equal(shown.since, 20);

  shown.began(undefined);
  shown.follow(() => 'unknown');
  shown.keep('unknown');
  assert.equal(shown.since, undefined);
});
