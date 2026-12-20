import assert from 'node:assert/strict';
import { it } from 'node:test';
import { Script } from 'node:vm';

import { build } from 'vite';

import {
  markdownAssetHeaders,
  markdownFrameContentPolicy,
  MARKDOWN_FRAME_MODULE,
  MARKDOWN_FRAME_PAGE,
} from '#api/routes/markdown-assets.mjs';

import { markdownAssets } from '../../.storybook/markdown-assets.mjs';

it('bundles the diagram frame with its static hosting policies', async () => {
  const output = await build({
    configFile: false,
    publicDir: false,
    logLevel: 'error',
    build: {
      write: false,
      lib: {
        entry: 'web/js/components/markdown/limits.mjs',
        formats: ['es'],
      },
    },
    plugins: [markdownAssets()],
  });
  const bundle = Array.isArray(output) ? output[0] : output;
  assert.ok(bundle && 'output' in bundle);
  const assets = new Map(
    bundle.output.flatMap(file =>
      file.type === 'asset' ? [[`/${file.fileName}`, String(file.source)]] : []
    )
  );
  const scriptPath = MARKDOWN_FRAME_MODULE.replace(/\.mjs$/, '.js');
  const headers = assets.get('/_headers');
  assert.ok(headers);
  for (const [path, original] of [
    [MARKDOWN_FRAME_PAGE, MARKDOWN_FRAME_PAGE],
    [scriptPath, MARKDOWN_FRAME_MODULE],
  ]) {
    assert.ok(assets.has(path));
    const lines = Object.entries(markdownAssetHeaders(original)).map(
      ([name, value]) => `  ${name}: ${value}`
    );
    assert.ok(headers.includes([path, ...lines, ''].join('\n')));
  }
  const frame = assets.get(MARKDOWN_FRAME_PAGE) ?? '';
  assert.ok(frame.includes(`content="${markdownFrameContentPolicy}"`));
  assert.match(frame, /<script src="\.\/diagram-frame\.js"><\/script>/);
  const script = assets.get(scriptPath) ?? '';
  assert.match(script, /markdown-diagram/);
  assert.doesNotThrow(() => new Script(script));
});
