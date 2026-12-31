import assert from 'node:assert/strict';
import { it } from 'node:test';

import { compare, page, select } from '../visual.mjs';

/**
 * @param {string} image - Layout, component and story
 * @param {{ status?: string, changed?: boolean }} [result] - Test result
 * @returns {{ fullName: string; status: string; meta: { visual: { image: string; changed: boolean | undefined; }; }; }} A test result with that screenshot.
 */
const story = (image, { status = 'passed', changed } = {}) => ({
  fullName: image,
  status,
  meta: { visual: { image, changed } },
});

/**
 * @param {ReturnType<typeof story>[]} assertionResults - Stories of a file
 * @returns {{ testResults: { name: string; status: string; message: string; assertionResults: { fullName: string; status: string; meta: { visual: { image: string; changed: boolean | undefined; }; }; }[]; }[]; }} A test run's report.
 */
const report = (...assertionResults) => ({
  testResults: [
    { name: 'a.stories.mjs', status: 'passed', message: '', assertionResults },
  ],
});

it('selects no story for changes that cannot show', () => {
  const selected = select([
    'package-lock.json',
    'docs/api/openapi.json',
    'scripts/visual.mjs',
    'web/js/types.d.ts',
    'src/README.md',
    'src/__tests__/fixtures/temp.mjs',
    'src/executor/__tests__/prompt.test.mjs',
    'web/js/components/__tests__/tab-bar.test.mjs',
  ]);
  assert.deepEqual(selected, []);
});

it('selects the stories of a component whatever else changed', () => {
  const file = 'web/js/components/__tests__/disclosure.stories.mjs';
  const selected = select([
    'docs/queue.md',
    'web/js/components/disclosure.mjs',
  ]);
  assert.ok(selected?.includes(file));
});

it('selects every story for stylesheets and shared setup', () => {
  assert.equal(select(['web/css/app.css']), null);
  assert.equal(select(['.storybook/preview.mjs']), null);
});

it('lists changed, new and removed stories', () => {
  const before = report(story('a/same'), story('a/other'), story('a/gone'));
  const after = report(
    story('a/same'),
    story('a/other', { changed: true }),
    story('a/fresh', { changed: false })
  );
  assert.deepEqual(compare(before, after), {
    changed: ['a/other'],
    added: ['a/fresh'],
    removed: ['a/gone'],
    failed: [],
  });
});

it('reports a broken story as failed on its side only', () => {
  const broken = { status: 'failed' };
  const before = report(story('a/mended', broken), story('a/broken'));
  const after = report(
    story('a/mended', { changed: false }),
    story('a/broken', broken)
  );
  assert.deepEqual(compare(before, after), {
    changed: [],
    added: [],
    removed: [],
    failed: ['main: a/mended', 'here: a/broken'],
  });
});

it('reports a story file that does not load', () => {
  const [file] = report().testResults;
  const broken = {
    testResults: [{ ...file, status: 'failed', message: 'No such export' }],
  };
  const { failed } = compare(report(), broken);
  assert.deepEqual(failed, ['here: a.stories.mjs: No such export']);
});

it('shows every image of a difference and none that is missing', () => {
  const html = page(
    { changed: ['a/other'], added: ['a/fresh'], removed: ['a/gone'] },
    path => path !== 'after/a/other-diff.png'
  );
  const sources = [...html.matchAll(/src="([^"]+)"/g)].map(match => match[1]);
  assert.deepEqual(sources, [
    'before/a/other.png',
    'after/a/other-actual.png',
    'after/a/fresh-reference.png',
    'before/a/gone.png',
  ]);
});
