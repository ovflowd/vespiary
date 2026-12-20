import { readFile } from 'node:fs/promises';

import { markdownAssetHeaders } from '../src/api/routes/markdown-assets.mjs';

/**
 * Runs the diagram stories through the same sandbox headers used by the daemon.
 * @returns {import('vite').Plugin} Vite server middleware
 */
export const markdownAssets = () => ({
  name: 'vespiary-markdown-assets',
  /** @param {import('vite').ViteDevServer} server - Storybook server */
  configureServer(server) {
    server.middlewares.use(async (request, response, next) => {
      const url = request.url?.split('?')[0] ?? '';
      const headers = markdownAssetHeaders(url);
      if (!Object.keys(headers).length) {
        next();
        return;
      }
      const body = await readFile(
        new URL(`../web/${url.slice(4)}`, import.meta.url)
      );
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
});
