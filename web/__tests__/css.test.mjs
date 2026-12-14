import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { WEB_DIR } from '#api/routes/web-assets.mjs';

const source = await readFile(join(WEB_DIR, 'css/app.css'), 'utf8');
const css = source.replaceAll(/\/\*[\s\S]*?\*\//g, '');

/** Innermost rule blocks (media queries flattened): selector and declarations. */
const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(found => ({
  selector: found[1].trim(),
  body: found[2],
}));

/**
 * The values a rule body declares for a property.
 *
 * @param {string} body - Declarations of a rule
 * @param {string} property - e.g. `overflow-x`
 * @returns {string[]} Every value set for it, trimmed
 */
const declared = (body, property) =>
  [
    ...body.matchAll(new RegExp(`(?:^|;|\\s)${property}\\s*:\\s*([^;]+)`, 'g')),
  ].map(found => found[1].trim());

/**
 * `minmax(…)` calls of a track list, nested parentheses included.
 *
 * @param {string} value - A grid track list
 * @returns {string[]} Each call, as written
 */
const minmaxCalls = value => {
  const calls = [];
  for (
    let start = value.indexOf('minmax(');
    start !== -1;
    start = value.indexOf('minmax(', start + 1)
  ) {
    let depth = 0;
    let end = start + 'minmax'.length;
    do {
      if (value[end] === '(') {
        depth++;
      } else if (value[end] === ')') {
        depth--;
      }
      end++;
    } while (depth > 0 && end < value.length);
    calls.push(value.slice(start, end));
  }
  return calls;
};

describe('dashboard stylesheet on narrow screens', () => {
  it('the rules were found', () => {
    assert.ok(rules.length > 100, `parsed ${rules.length} rules`);
  });

  it('every scroll container positions its content, so absolutely positioned children are clipped by it', () => {
    for (const { selector, body } of rules) {
      const overflow = [
        ...declared(body, 'overflow'),
        ...declared(body, 'overflow-x'),
        ...declared(body, 'overflow-y'),
      ];
      if (!overflow.some(value => /\b(auto|scroll)\b/.test(value))) {
        continue;
      }
      const position = declared(body, 'position');
      assert.ok(
        position.some(value =>
          /^(relative|absolute|fixed|sticky)$/.test(value)
        ),
        `${selector} scrolls but has no position: an .sr-only child would widen the page`
      );
    }
  });

  it("no grid track grows to its content's width", () => {
    for (const { selector, body } of rules) {
      for (const value of declared(body, 'grid-template-columns')) {
        const calls = minmaxCalls(value);
        let rest = value;
        for (const call of calls) {
          rest = rest.replace(call, '');
        }
        assert.doesNotMatch(
          rest,
          /\bfr\b|\dfr/,
          `${selector}: a bare fr track has an automatic minimum (${value})`
        );
        for (const call of calls) {
          assert.doesNotMatch(
            call,
            /^minmax\(\s*(auto|min-content|max-content)\s*,/,
            `${selector}: ${call} grows to its content`
          );
        }
      }
    }
  });
});
