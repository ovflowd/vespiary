import assert from 'node:assert/strict';
import { it } from 'node:test';

import {
  browse,
  browseParams,
  detailTab,
  nodeRequirements,
  summarizeFits,
} from '../marketplace.mjs';

const base = {
  name: 'Zeta',
  id: 'z',
  icon: 'ollama',
  category: 'ollama',
  description: 'Code assistant',
  tags: ['tools'],
  count: 2,
  recent: 1,
  meta: '',
};
const entries = [
  {
    ...base,
    sizes: [
      { id: 'z:2b', sizeBytes: 2e9, fits: true, installed: false },
      { id: 'z:32b', sizeBytes: 20e9, fits: false, installed: true },
    ],
  },
  {
    ...base,
    name: 'Alpha',
    id: 'a',
    category: 'mlx',
    count: 0,
    recent: 2,
    sizes: [{ id: 'a:7b', sizeBytes: 6e9, fits: true, installed: false }],
  },
];

/**
 * @param {string} query - Browse filters
 * @returns {string[]} Ordered results
 */
const search = query =>
  browse(entries, new URLSearchParams(query)).map(item => item.id);

it('matches every term across names, descriptions and variants', () => {
  assert.deepEqual(search('q=CODE+2b&category=ollama&tag=tools'), ['z']);
  assert.deepEqual(search('q=code&tag=vision'), []);
  assert.deepEqual(search('category=mlx&size=medium'), ['a']);
});
it('requires a single matching download on the target', () => {
  assert.deepEqual(search('fit=yes&state=installed'), []);
  assert.deepEqual(search('size=large&state=installed'), ['z']);
  assert.deepEqual(search('size=small&fit=yes'), ['z']);
});
it('filters integrations with known connection counts', () => {
  assert.deepEqual(
    browse(
      [base, { ...base, count: null }, { ...base, count: 0 }],
      new URLSearchParams('state=available')
    ).map(item => item.count),
    [0]
  );
});
it('sorts by local popularity, recency, name and smallest eligible size', () => {
  assert.deepEqual(search('sort=newest'), ['a', 'z']);
  assert.deepEqual(search('sort=name'), ['a', 'z']);
  assert.deepEqual(search('sort=size'), ['z', 'a']);
  assert.deepEqual(search('sort=popular'), ['z', 'a']);
});

it('ranks model downloads independently of local installations', () => {
  const models = entries.map((item, index) => ({
    ...item,
    downloads: index + 1,
  }));
  assert.deepEqual(
    browse(models, new URLSearchParams()).map(item => item.id),
    ['a', 'z']
  );
});

it('requires vision, fit, size, installation and search on the same Gemma variant', () => {
  const gemma = {
    ...base,
    id: 'gemma3',
    tags: ['vision'],
    sizes: [
      { id: 'gemma3:1b', sizeBytes: 1e9, fits: true, installed: false },
      { id: 'gemma3:12b', sizeBytes: 8e9, fits: false, installed: true },
    ],
  };
  for (const query of [
    'tag=vision&fit=yes',
    'tag=vision&size=small',
    'q=vision+gemma3:1b',
    'q=gemma3:1b+gemma3:12b',
    'tag=vision&state=installed&q=gemma3:1b',
  ]) {
    assert.deepEqual(browse([gemma], new URLSearchParams(query)), []);
  }
  assert.deepEqual(
    browse(
      [gemma],
      new URLSearchParams('tag=vision&state=installed&size=medium')
    )[0].sizes,
    [gemma.sizes[1]]
  );
});

it('opens linked detail tabs and returns to the filtered result page', () => {
  const query = new URLSearchParams(
    'category=models&q=code&page=4&node=n&from=marketplace&tab=permissions'
  );
  assert.equal(detailTab(query), 'permissions');
  assert.equal(
    browseParams(query).toString(),
    'category=models&q=code&page=4&node=n'
  );
  assert.equal(detailTab(query), 'permissions');
  query.set('tab', 'other');
  assert.equal(detailTab(query), 'overview');
});

it('explains architecture, memory and disk failures without inventing missing metrics', () => {
  const entry = { node: { id: 'n' }, platformArch: 'linux-x64' };
  const variant = {
    sizeBytes: 2048,
    fits: [{ nodeId: 'n', level: 'none', text: '4 GB needed' }],
  };
  assert.match(
    nodeRequirements({ ...variant, fits: [] }, entry).message,
    /Unsupported architecture \(linux-x64\)/
  );
  assert.match(
    nodeRequirements(variant, { ...entry, freeDiskBytes: 0 }).message,
    /Insufficient memory: 4 GB needed.*Low disk space/
  );
  const fits = {
    ...variant,
    fits: [{ nodeId: 'n', level: 'gpu', text: 'Fits GPU' }],
  };
  assert.equal(nodeRequirements(fits, entry).denied, null);
  assert.match(nodeRequirements(fits, entry).message, /Disk space unknown/);
  assert.equal(
    nodeRequirements(fits, { ...entry, freeDiskBytes: 2048 }).message,
    'Fits GPU'
  );
  // Models can be on another disk than the one that is measured.
  const full = nodeRequirements(fits, { ...entry, freeDiskBytes: 1024 });
  assert.equal(full.denied, null);
  assert.match(full.message, /^Fits GPU · Low disk space: 1.0 KiB free/);
});

it('ranks usable nodes first and counts neither unsupported nor offline nodes', () => {
  const fits = ['none', 'cpu', 'gpu', 'partial', 'gpu', 'unknown'].map(
    (level, i) => ({
      nodeId: String(i),
      node: String(i),
      level,
      text: level,
    })
  );
  const summary = summarizeFits({ fits, sizeBytes: 100 }, [
    { node: { id: '2', name: 'offline' }, error: 'offline' },
    { node: { id: '3', name: 'full' }, freeDiskBytes: 0 },
    { node: { id: '6', name: 'other' }, platformArch: 'arm64' },
  ]);
  assert.equal(summary.count, 3);
  assert.deepEqual(
    summary.fits.map(fit => fit.level),
    ['gpu', 'partial', 'cpu', 'none', 'unsupported', 'unavailable', 'unknown']
  );
  assert.match(summary.fits[4].text, /Unsupported architecture/);
  assert.match(summary.fits[5].text, /Node unavailable/);
  assert.equal(fits[0].level, 'none');
});
