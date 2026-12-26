import assert from 'node:assert/strict';
import { globSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { it } from 'node:test';

import { PROVIDER_IDS } from '#config/constants.mjs';

const providers = new RegExp(`\\b(?:${PROVIDER_IDS.join('|')})\\b`, 'iu');
const controls = /<select\b[\s\S]*?<\/select>|<\$\{SelectField\}[\s\S]*?\/>/gu;
const choices =
  /model|effort|provider|\b(?:gpt|opus|sonnet|haiku|xhigh)\b|\blow\b[\s\S]*\bhigh\b/iu;

/** Inspect both native markup and the shared native select wrapper.
 * @param {string} source - Dashboard module
 * @returns {string[]} Inspect both native markup and the shared native select wrapper.
 */
const violations = source =>
  Array.from(source.matchAll(controls), match => match[0]).filter(
    control =>
      // Node pickers on the Models page name nodes, not models.
      !control.includes('nodeLabel(') &&
      (providers.test(control) || choices.test(control))
  );

it('recognizes model lists, provider options and literal effort levels', () => {
  assert.equal(
    violations('<select><option>gpt-5.5</option></select>').length,
    1
  );
  for (const id of PROVIDER_IDS) {
    assert.equal(
      violations(`<select><option>${id}</option></select>`).length,
      1
    );
  }
  assert.equal(
    violations(
      '<select>${models.map(option)}</select><${SelectField} options=${PROVIDER_OPTIONS} /><select><option>low</option><option>high</option></select>'
    ).length,
    3
  );
});

it('keeps dashboard model, provider and effort choices in the shared popover', () => {
  const cwd = join(import.meta.dirname, '..');
  const failures = globSync('**/*.mjs', {
    cwd,
    exclude: ['**/__tests__/**', 'vendor/**', 'components/model-popover.mjs'],
  }).flatMap(file =>
    violations(readFileSync(join(cwd, file), 'utf8')).map(control => ({
      file,
      control,
    }))
  );
  assert.deepEqual(failures, []);
});
