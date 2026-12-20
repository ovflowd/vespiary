export const MERMAID_ASSET = '/ui/vendor/mermaid/mermaid.mjs';

const frameRoot = '/ui/js/components/markdown/';
export const MARKDOWN_FRAME_PAGE = `${frameRoot}diagram-frame.html`;
export const MARKDOWN_FRAME_MODULE = `${frameRoot}diagram-frame.mjs`;
export const markdownFrameContentPolicy = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'unsafe-inline'",
  'img-src data:',
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');
const framePolicy = `${markdownFrameContentPolicy}; frame-ancestors 'self'; sandbox allow-scripts`;

const frameModules = new Set([
  MARKDOWN_FRAME_MODULE,
  `${frameRoot}diagram-svg.mjs`,
  `${frameRoot}limits.mjs`,
  MERMAID_ASSET,
]);

/**
 * Isolates Mermaid's inline drawing styles from the dashboard's policy.
 * Only public renderer modules may be read from an opaque-origin frame.
 * @param {string} path - A dashboard asset URL
 * @returns {Record<string, string>} Response headers for the asset
 */
export const markdownAssetHeaders = path => {
  if (path === MARKDOWN_FRAME_PAGE) {
    return { 'content-security-policy': framePolicy };
  }
  return frameModules.has(path) ? { 'access-control-allow-origin': '*' } : {};
};

/**
 * Includes only the browser modules of the Markdown libraries.
 * @param {string} path - An asset path relative to web/
 * @returns {boolean} Whether the dashboard serves it
 */
export const isMarkdownVendor = path =>
  /^vendor\/(?:markdown-it|markdown-it-footnote|highlight)\/[\w.-]+\.mjs$/.test(
    path
  );
