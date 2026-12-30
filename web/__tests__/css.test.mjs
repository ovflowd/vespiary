import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';

import { WEB_DIR } from '#api/routes/web-assets.mjs';

/**
 * Read the dashboard stylesheet and its local imports.
 * @param {string} name - Stylesheet filename
 * @returns {Promise<string>} Stylesheet with its imports expanded
 */
const readCss = async name => {
  const source = await readFile(join(WEB_DIR, 'css', name), 'utf8');
  const css = source.replaceAll(/\/\*[\s\S]*?\*\//g, '');
  const imports = [
    ...css.matchAll(/^@import ['"]\.\/((?:[\w-]+\/)*[\w-]+\.css)['"];/gm),
  ];
  let expanded = css;
  for (const [statement, file] of imports) {
    const imported = await readCss(join(dirname(name), file));
    expanded = expanded.replace(statement, () => imported);
  }
  return expanded;
};
const css = await readCss('app.css');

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

  it('checks rules from imported stylesheets', () => {
    assert.ok(rules.some(rule => rule.selector === '.md-options.md-grid'));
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

describe('dashboard stylesheet layout', () => {
  it('fits the seven overview tiles in one row at desktop widths', () => {
    const wide = css.match(
      /@container page \(min-width: (\d+)rem\)\s*\{\s*\.overview-stats\s*\{([^}]*)\}/
    );
    assert.ok(wide, 'a desktop rule for the overview tiles');
    assert.ok(
      Number(wide[1]) * 16 <= 1440 - 240 - 80,
      'it fits beside navigation at 1440px'
    );
    assert.deepEqual(declared(wide[2], 'grid-template-columns'), [
      'repeat(7, minmax(0, 1fr))',
    ]);
  });

  it('never makes a table cell a flex or grid container', () => {
    for (const { selector, body } of rules) {
      const cells = selector
        .split(',')
        .map(part => part.trim())
        .filter(part => /(^|[\s>+~])t[dh](?=$|[.:[])/.test(part));
      if (cells.length === 0) {
        continue;
      }
      for (const value of declared(body, 'display')) {
        assert.doesNotMatch(
          value,
          /flex|grid/,
          `${selector}: display ${value}`
        );
      }
    }
  });

  it('gives compact actions matching heights and keeps icon buttons square', () => {
    const row = rules.find(rule =>
      rule.selector.startsWith(".control-row[data-size='small'],")
    );
    const square = rules.find(
      rule => rule.selector === ':scope.control-row :is(button, .button).icon'
    );
    assert.ok(square && row);
    assert.deepEqual(declared(square.body, 'width'), ['var(--control-height)']);
    assert.deepEqual(declared(square.body, '--icon-height'), [
      'var(--control-height)',
    ]);
    const icon = rules.find(
      rule => rule.selector === 'button.icon,\n.button.icon'
    );
    const compact = rules.find(
      rule => rule.selector === ':is(button, .button).icon.small'
    );
    assert.ok(row && icon && compact, 'rules for row actions and icons');
    assert.deepEqual(
      declared(row.body, '--control-height'),
      declared(compact.body, '--icon-height')
    );
    assert.deepEqual(declared(icon.body, 'width'), ['var(--icon-height)']);
    assert.deepEqual(declared(icon.body, 'height'), ['var(--icon-height)']);
    for (const selector of [
      "button[aria-busy='true']:has(> .action-progress) > svg.icon:first-child",
      "button[aria-busy='true'] > .spinner + svg.icon",
    ]) {
      const busy = rules.find(rule =>
        rule.selector.split(',\n').includes(selector)
      );
      assert.deepEqual(
        declared(busy?.body ?? '', 'display'),
        ['none'],
        'a busy square button shows only its spinner'
      );
    }
  });

  it('names nothing like a social button, which ad blockers hide', () => {
    const social = rules
      .flatMap(({ selector }) => selector.match(/\.[\w-]+/g) ?? [])
      .filter(name =>
        /^\.(?:share|sharing|social|sponsor)s?(?:[-_]|$)/.test(name)
      );
    assert.deepEqual([...new Set(social)], []);
  });

  it('paints a share bar in a calm colour: a large share is not a warning', () => {
    const share = rules.filter(rule => rule.selector.includes('.portion-bar'));
    assert.ok(share.length > 0);
    for (const { selector, body } of share) {
      assert.doesNotMatch(body, /--danger/, selector);
    }
  });
});

describe('dashboard stylesheet: toggles and terminal views', () => {
  it("draws a tab's focus ring inside it, where the scrolling tab list cannot clip it", () => {
    const list = rules.find(rule => rule.selector === '.tabs');
    assert.ok(list, 'a rule for the tab list');
    assert.match(declared(list.body, 'overflow-x').join(), /auto|scroll/);
    const focused = rules.find(
      rule => rule.selector === ".tabs [role='tab']:focus-visible"
    );
    assert.ok(focused, 'a focus rule for tabs');
    const [offset = ''] = declared(focused.body, 'outline-offset');
    assert.match(offset, /^-\d/, 'the outline is drawn inside the tab');
    const [shadow = ''] = declared(focused.body, 'box-shadow');
    assert.match(shadow, /^inset\b.*var\(--focus\)$/);
    const [ring = ''] = declared(focused.body, 'outline');
    assert.match(ring, /transparent/, 'forced colours still get an outline');
    const page = rules.find(rule => rule.selector === ':focus-visible');
    const [width = ''] = declared(page?.body ?? '', 'outline');
    assert.equal(
      ring.split(' ')[0],
      width.split(' ')[0],
      'as thick as the ring everywhere else'
    );
  });

  it('a checkbox label reads as body text, not as a bold field heading', () => {
    const heading = rules.find(rule =>
      rule.selector.split(',').some(part => part.trim() === '.field > label')
    );
    const toggle = rules.find(rule => rule.selector === '.field > label.check');
    assert.ok(heading && toggle, 'both rules exist');
    assert.deepEqual(declared(heading.body, 'font-weight'), ['600']);
    assert.deepEqual(declared(toggle.body, 'font-weight'), ['400']);
  });

  it('a terminal snapshot never wraps a second time and scrolls sideways', () => {
    const terminal = rules.find(rule => rule.selector === '.log.terminal');
    assert.ok(terminal);
    assert.deepEqual(declared(terminal.body, 'white-space'), ['pre']);
    const log = rules.find(rule => rule.selector === '.log');
    assert.ok(log);
    assert.deepEqual(declared(log.body, 'overflow'), ['auto']);
  });
});
