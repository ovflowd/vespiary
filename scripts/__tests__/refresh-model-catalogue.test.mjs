import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  parseHuggingFaceModel,
  parseOllamaLibrary,
  parseSize,
  refresh,
} from '../refresh-model-catalogue.mjs';

/**
 * A tag row as ollama.com's library page draws it for small screens.
 *
 * @param {string} id - `model:tag`
 * @param {string} facts - `5.2GB · 40K context window · Text · 1 year ago`
 * @returns {string} The row
 */
const row = (id, facts) =>
  `<a href="/library/${id}" class="sm:hidden flex flex-col"> <span class="flex items-center"> <p class="block">${id}</p> </span> <p class="flex text-neutral-500">${facts}</p> </a>`;

const PAGE = `<!doctype html><html><head>
<meta name="description" content="Qwen3 is the latest generation of models &amp; more." />
</head><body>
<span >1.2M</span><span class="hidden sm:flex">&nbsp;Downloads</span>
<span title="Oct 10, 2025 8:18 PM UTC">Updated</span>
<span class="inline-flex items-center rounded-md bg-indigo-50 px-2">tools</span>
<span class="inline-flex items-center rounded-md bg-indigo-50 px-2">thinking</span>
<span class="inline-flex items-center rounded-md bg-indigo-50 px-2">cloud</span>
${row('qwen3:latest', '5.2GB · 40K context window · Text · 1 year ago')}
${row('qwen3:0.6b', '523MB · 40K context window · Text · 1 year ago')}
${row('qwen3:8b', '5.2GB · 40K context window · Text · 1 year ago')}
${row('qwen3:480b-cloud', '- · 256K context window · Text · 1 month ago')}
${row('other:1b', '1GB · 4K context window · Text · 1 year ago')}
</body></html>`;

/**
 * ollama.com and Hugging Face as the refresh reads them: one library page,
 * any repo, and 404 for the rest.
 *
 * @type {typeof fetch}
 */
const fetcher = async input => {
  const url = String(input);

  if (url.endsWith('/library/qwen3')) {
    return new Response(PAGE);
  }

  if (url.includes('huggingface.co')) {
    return Response.json({
      downloadsAllTime: 1234,
      lastModified: '2025-03-01T10:00:00Z',
      siblings: [{ size: 7 }],
      cardData: {},
    });
  }

  return new Response('gone', { status: 404 });
};

describe('refresh-model-catalogue', () => {
  it('reads sizes in decimal units', () => {
    assert.equal(parseSize('5.2GB'), 5_200_000_000);
    assert.equal(parseSize('523MB'), 523_000_000);
    assert.equal(parseSize('-'), null);
    assert.equal(parseSize('1..2GB'), null);
  });

  it("reads a library page's summary, capabilities and tags", () => {
    const page = parseOllamaLibrary(PAGE, 'qwen3');

    assert.equal(
      page.description,
      'Qwen3 is the latest generation of models & more.'
    );
    assert.deepEqual(page.tags, ['tools', 'thinking']);
    assert.deepEqual(page.variants, [
      {
        id: 'qwen3:0.6b',
        label: '0.6b',
        sizeBytes: 523_000_000,
        context: '40K',
      },
      {
        id: 'qwen3:8b',
        label: '8b',
        sizeBytes: 5_200_000_000,
        context: '40K',
        default: true,
      },
    ]);
  });

  it("sums a Hugging Face repo's files and reads its license", () => {
    assert.deepEqual(
      parseHuggingFaceModel({
        siblings: [{ size: 10 }, { size: 32 }, {}],
        cardData: { license: 'apache-2.0' },
      }),
      { sizeBytes: 42, license: 'apache-2.0' }
    );
  });

  it('refreshes each entry and keeps one whose page fails', async () => {
    const mlx = {
      runtime: 'mlx',
      name: 'qwen3-mlx',
      family: 'Qwen3',
      description: 'curated',
      license: 'MIT',
      tags: ['tools'],
      variants: [
        {
          id: 'mlx-community/Qwen3-8B-4bit',
          label: '8B',
          sizeBytes: 0,
          context: null,
        },
      ],
    };
    const gone = { ...mlx, runtime: 'ollama', name: 'gone', variants: [] };
    const { catalogue, failures } = await refresh(
      {
        refreshedAt: '2026-01-01',
        models: [
          { ...mlx, runtime: 'ollama', name: 'qwen3', variants: [] },
          mlx,
          gone,
        ],
      },
      { fetcher, today: '2026-12-18' }
    );

    assert.equal(catalogue.refreshedAt, '2026-12-18');
    assert.equal(catalogue.models[0].variants.length, 2);
    assert.equal(catalogue.models[0].downloads, 1200000);
    assert.equal(catalogue.models[0].updatedAt, '2025-10-10');
    assert.equal(catalogue.models[1].downloads, 1234);
    assert.equal(catalogue.models[1].updatedAt, '2025-03-01');
    assert.equal(catalogue.models[1].variants[0].sizeBytes, 7);
    assert.equal(catalogue.models[1].license, 'MIT');
    assert.deepEqual(catalogue.models[2], gone);
    assert.equal(failures.length, 1);
  });
});
