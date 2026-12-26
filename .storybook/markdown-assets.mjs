import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import { build } from 'vite';

import {
  markdownAssetHeaders,
  markdownFrameContentPolicy,
  MARKDOWN_FRAME_MODULE,
  MARKDOWN_FRAME_PAGE,
} from '../src/api/routes/markdown-assets.mjs';

/** @import { Plugin, ViteDevServer } from 'vite' */

/**
 * Finds a diagram asset at the same path the daemon serves it.
 * @param {string} url - Dashboard asset URL
 * @returns {URL} Source file
 */
const sourceFile = url => new URL(`../web/${url.slice(4)}`, import.meta.url);

/**
 * Bundles the classic script so an opaque-origin frame works on static hosts
 * that cannot add CORS headers for ES module imports.
 * @returns {Promise<string>} The standalone frame script
 */
const buildFrameScript = async () => {
  const output = await build({
    configFile: false,
    publicDir: false,
    logLevel: 'error',
    build: {
      write: false,
      lib: {
        entry: fileURLToPath(sourceFile(MARKDOWN_FRAME_MODULE)),
        formats: ['iife'],
        name: 'MarkdownDiagram',
      },
    },
  });
  const bundle = Array.isArray(output) ? output[0] : output;
  const script = bundle && 'output' in bundle ? bundle.output[0] : undefined;
  if (script?.type !== 'chunk') {
    throw new Error('Missing built Markdown diagram script');
  }
  return script.code;
};

/**
 * Runs diagram stories under the dashboard policy in dev and static builds.
 * @returns {Plugin} Storybook diagram assets
 */
export const markdownAssets = () => ({
  name: 'vespiary-markdown-assets',
  /** @param {ViteDevServer} server - Storybook server */
  configureServer(server) {
    server.middlewares.use(async (request, response, next) => {
      const url = request.url?.split('?')[0] ?? '';
      const headers = markdownAssetHeaders(url);
      if (!Object.keys(headers).length) {
        next();
        return;
      }
      const body = await readFile(sourceFile(url));
      response.setHeader(
        'content-type',
        url.endsWith('.html') ? 'text/html' : 'text/javascript'
      );
      for (const [name, value] of Object.entries(headers)) {
        response.setHeader(name, value);
      }
      response.end(body);
    });
  },
  /** Emits the frame and the matching static host response policies. */
  async generateBundle() {
    const scriptPath = MARKDOWN_FRAME_MODULE.replace(/\.mjs$/, '.js');
    const script = await buildFrameScript();
    const frame = await readFile(sourceFile(MARKDOWN_FRAME_PAGE), 'utf8');
    const page = frame
      .replace(
        '    <title>',
        `    <meta http-equiv="Content-Security-Policy" content="${markdownFrameContentPolicy}" />\n    <title>`
      )
      .replace(
        'type="module" src="./diagram-frame.mjs"',
        'src="./diagram-frame.js"'
      );
    const headers = [MARKDOWN_FRAME_PAGE, scriptPath]
      .map(path =>
        [
          path,
          ...Object.entries(
            markdownAssetHeaders(
              path === scriptPath ? MARKDOWN_FRAME_MODULE : path
            )
          ).map(([name, value]) => `  ${name}: ${value}`),
        ].join('\n')
      )
      .join('\n');
    for (const [fileName, source] of [
      [MARKDOWN_FRAME_PAGE.slice(1), page],
      [scriptPath.slice(1), script],
      ['_headers', `${headers}\n`],
    ]) {
      this.emitFile({ type: 'asset', fileName, source });
    }
  },
});
