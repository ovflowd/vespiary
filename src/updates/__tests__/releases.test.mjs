import assert from 'node:assert/strict';
import { it } from 'node:test';

import { defaultUpdatesDeps } from '../index.mjs';
import { releaseFeed, releaseParams } from '../releases.mjs';

it('shares public release lookups, ignoring drafts and non-version tags', async () => {
  const urls = /** @type {string[]} */ ([]);
  const row = {
    tag_name: 'rust-v1.2.3',
    published_at: null,
    body: '- Fixed',
    draft: false,
  };
  const feed = releaseFeed({
    ...defaultUpdatesDeps(),
    fetchJson: async url => {
      urls.push(url);
      return [row, { ...row, draft: true }, { ...row, tag_name: 'latest' }];
    },
  });
  const releases = await feed('codex');
  await feed('codex');
  assert.deepEqual(urls, [
    'https://api.github.com/repos/openai/codex/releases?per_page=30',
  ]);
  assert.deepEqual(releases, [
    {
      version: '1.2.3',
      date: null,
      notes: '- Fixed',
      url: 'https://github.com/openai/codex/releases/tag/rust-v1.2.3',
    },
  ]);
  assert.equal(releaseParams.safeParse({ component: 'other' }).success, false);
});

it('keeps upstream failures out of update reports', async () => {
  const feed = releaseFeed({
    ...defaultUpdatesDeps(),
    fetchJson: async () => null,
  });
  const releases = await feed('claude');
  assert.deepEqual(releases, []);
});
