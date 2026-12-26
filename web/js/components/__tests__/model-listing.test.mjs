import assert from 'node:assert/strict';
import { it } from 'node:test';

import { modelListing } from '../model-catalogue.mjs';

const model = {
  runtime: 'ollama',
  family: 'Example model',
  tags: ['code', 'small'],
  description: 'A catalogue fixture',
  license: 'MIT',
  updatedAt: 1740000000000,
};

it('uses the leading variant for the version and download size', () => {
  assert.deepEqual(modelListing(model, { label: '4B', sizeBytes: 1024 }), {
    category: 'models',
    mark: 'listed',
    version: '4B',
    size: '1.0 KiB',
    kindLabel: 'Model',
    source: 'Ollama',
    license: model.license,
    updatedAt: model.updatedAt,
    name: model.family,
    icon: 'ollama',
    tags: ['Ollama', 'code', 'small'],
    description: model.description,
  });
});

it('keeps the family details when no variant matches', () => {
  const listing =
    /** @type {{version?:string,size:string|null,tags:string[]}} */ (
      modelListing(model, undefined)
    );
  assert.equal(listing.version, undefined);
  assert.equal(listing.size, null);
  assert.deepEqual(listing.tags, ['Ollama', 'code', 'small']);
});
