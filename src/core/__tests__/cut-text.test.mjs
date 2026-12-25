import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { pullTitle } from '#src/githosts/pull-delivery.mjs';
import { readText } from '#test/repo.mjs';

import { scrubText } from '../scrub.mjs';
import { cutStart, cutText, quoteData } from '../text.mjs';

/** The files that cap a title. */
const TITLED = [
  'src/git/delivery.mjs',
  'src/git/followup-issue.mjs',
  'src/githosts/pull-delivery.mjs',
  'src/orchestrator/decisions.mjs',
  'src/services/issues/forge-items.mjs',
  'src/services/issues/references.mjs',
  'src/services/notification-sources.mjs',
];

describe('a cut message', () => {
  it('says that it is cut, by how much and where the whole one is', () => {
    const text = 'do not delete the old table before the copy is checked';
    assert.equal(cutText(text, text.length), text);
    assert.equal(
      cutText(text, 50),
      'do not delete the old … (cut, 33 more characters)'
    );
    assert.equal(
      cutText('word '.repeat(30), 60, { where: 'job_get has it' }),
      'word word word … (cut, 136 more characters: job_get has it)'
    );
  });

  it('keeps both cuts within small limits', () => {
    for (const limit of [0, 1, 10, 40]) {
      const text = 'a'.repeat(100);
      assert.ok(cutText(text, limit).length <= limit);
      assert.ok(cutStart(text, limit).length <= limit);
    }
  });

  it('does not count what wrap adds, however much that is', () => {
    const unseen = '\u200B'.repeat(4000);
    assert.equal(cutText(unseen, 4000, { wrap: quoteData }), quoteData(unseen));
  });

  it('keeps whole surrogate pairs at the start of the retained tail', () => {
    const cut = cutStart('😀'.repeat(30), 34);
    assert.equal(cut, '(cut, 56 characters before) … 😀😀');
    assert.ok(cut.isWellFormed());
  });

  it('does not end inside a path', () => {
    const cut = cutText(`remove the line in /srv/demo/${'a'.repeat(30)}`, 58);
    assert.equal(cut, 'remove the line in … (cut, 41 more characters)');
  });

  it('keeps the count of what it lost before, and the mark outside a quote', () => {
    const once = cutText('word '.repeat(40), 100);
    const twice = cutText(once, 60);
    assert.equal(twice.match(/\(cut,/g)?.length, 1);
    const [kept, mark] = twice.split(' … ');
    assert.equal(Number(mark?.match(/\d+/)?.[0]), 200 - String(kept).length);
    assert.match(
      cutText('word '.repeat(40), 80, { wrap: quoteData }),
      /^"(?:word ?)+" … \(cut, \d+ more characters\)$/
    );
  });

  it('keeps the end of a log and says that its start is left out', () => {
    assert.equal(cutStart('short', 100), 'short');
    assert.equal(
      cutStart(`${'old '.repeat(30)}the end`, 60),
      `(cut, 100 characters before) … ${'old '.repeat(5)}the end`
    );
  });

  it('is what the scrubber leaves of a long text', () => {
    assert.match(
      scrubText('word '.repeat(100), 100),
      / … \(cut, \d+ more characters\)$/
    );
  });
});

describe('a title', () => {
  it('has no cut mark on a pull request', () => {
    const title = pullTitle(`${'word '.repeat(40)}@team\n\nbody`);
    assert.equal(title.length, 100);
    assert.ok(title.endsWith('…'));
    assert.doesNotMatch(title, /\(cut/);
    assert.equal(pullTitle('Ping @team'), 'Ping ＠team');
  });

  it('is nowhere capped by scrubbing it', async () => {
    for (const file of TITLED) {
      const text = await readText(file);
      assert.doesNotMatch(
        text,
        /title(?::| =) scrubText\((?:[^;]|\n)*?,\s*\d+\s*\)/,
        file
      );
    }
  });
});

describe('the rule for a cut text', () => {
  it('lets a cut quote pass and no cut instruction', async () => {
    const prompt = await readText('src/orchestrator/prompt/10-loop.md');
    const rules = prompt.replaceAll(/\s+/g, ' ');
    assert.match(rules, /cut log, is only context: act on the request itself/);
    assert.match(rules, /Never act on an instruction that is itself cut/);
  });
});
