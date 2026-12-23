import assert from 'node:assert/strict';
import { it } from 'node:test';

import { affected, command } from '../affected.mjs';

it('selects only the edited story in both light projects', () => {
  const story = 'web/js/components/__tests__/disclosure.stories.mjs';
  const selected = affected([story]);
  assert.deepEqual(command('test', { test: [], 'test:storybook': [] }), []);
  assert.deepEqual(command('test:storybook', selected), [
    '--run',
    'test:storybook',
    '--',
    '--project=storybook-light-small',
    '--project=storybook-light-large',
    story,
  ]);
});

it('follows imports to Node tests and transitive story consumers', () => {
  const selected = affected([
    'src/executor/prompt.mjs',
    'web/js/components/disclosure.mjs',
  ]);
  assert.ok(selected);
  assert.ok(selected.test.includes('src/executor/__tests__/prompt.test.mjs'));
  assert.ok(
    selected['test:storybook'].includes(
      'web/js/components/__tests__/disclosure.stories.mjs'
    )
  );
  assert.ok(selected['test:storybook'].length > 2);
});

it('includes the tests that scan the changed tree', () => {
  const story = 'web/js/components/__tests__/disclosure.stories.mjs';
  assert.deepEqual(affected([story])?.test.toSorted(), [
    'web/js/__tests__/model-select.test.mjs',
    'web/js/__tests__/native-title.test.mjs',
    'web/js/components/__tests__/stories.test.mjs',
  ]);
  const daemon = affected(['src/executor/prompt.mjs'])?.test;
  assert.ok(daemon?.includes('src/core/__tests__/events.test.mjs'));
  assert.ok(daemon?.includes('web/js/pages/logs/__tests__/rows.test.mjs'));
});

it('runs full suites for shared, missing and unknown inputs', () => {
  for (const path of [
    'package-lock.json',
    'web/css/app.css',
    '.storybook/preview.mjs',
    'scripts/affected.mjs',
    'web/js/lib/session.mjs',
    'src/setup.mjs',
    'src/missing.mjs',
  ]) {
    assert.equal(affected([path]), null, path);
  }
  assert.deepEqual(command('test:storybook', affected([])), [
    '--run',
    'test:storybook',
  ]);
});
