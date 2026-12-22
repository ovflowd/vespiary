import assert from 'node:assert/strict';
import { it } from 'node:test';

import { affected, command } from '../affected.mjs';

it('selects only the edited story in both light projects', () => {
  const story = 'web/js/components/__tests__/disclosure.stories.mjs';
  const selected = affected([story]);
  assert.deepEqual(command('test', selected), []);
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
