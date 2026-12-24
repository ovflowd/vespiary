import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { READ_ROLES } from '#api/constants.mjs';
import { TAGS, V1 } from '#api/openapi/constants.mjs';
import { buildOpenApiDocument } from '#api/openapi/document.mjs';
import { OPERATIONS } from '#api/openapi/operations/index.mjs';

/** @import { Operation } from '#api/openapi/types.d.ts' */

/** Where the generated document is committed. */
export const DOCUMENT_FILE = 'docs/api/openapi.json';

/** The page whose route index is generated. */
export const API_PAGE = 'docs/api.md';

/** The markers around the generated part of `docs/api.md`. */
export const INDEX_START =
  '<!-- routes:start (node --run docs:api writes this part) -->';
export const INDEX_END = '<!-- routes:end -->';

/**
 * The OpenAPI document as committed: two-space JSON with a final newline.
 *
 * @returns {string} The file's text
 */
export const renderDocument = () =>
  `${JSON.stringify(buildOpenApiDocument(), null, 2)}\n`;

/**
 * Who may call an operation, as the route index's column says it: `read`
 * for the read roles, then any other role, then `may <action>` when a
 * dashboard session whose person may take that action may call it too, or
 * `any session` where it may for what is its own; `admin` is left out where
 * it goes without saying.
 *
 * @param {Operation} op - The operation
 * @returns {string} The label
 */
export const whoLabel = op => {
  if (op.roles.length === 0) {
    return 'anyone';
  }

  if (op.sessionOnly && !op.action) {
    return op.roles.includes('observer') ? 'any session' : 'owner session';
  }

  if (op.own) {
    return 'admin, any session for its own';
  }

  const roles = new Set(op.roles);
  /** @type {string[]} */
  const parts = [];

  if (READ_ROLES.every(role => roles.has(role))) {
    parts.push('read');

    for (const role of READ_ROLES) {
      roles.delete(role);
    }
  }

  roles.delete('admin');
  parts.push(...roles);

  if (op.loopback) {
    parts.push('loopback');
  }

  if (op.action) {
    parts.push(`may ${op.action}`);
  }

  return parts.length > 0 ? parts.join(', ') : 'admin';
};

/**
 * Whether a route is under `/api/v1`.
 *
 * @param {Operation} op - The operation
 * @returns {boolean} True when it is
 */
const underV1 = op => op.path.startsWith(`${V1}/`);

/**
 * A route as the index shows it: relative to `/api/v1` when under it,
 * unless its table also has routes outside, where `/mcp/clients` would read
 * as a path under `/mcp`.
 *
 * @param {Operation} op - The operation
 * @param {boolean} full - Whether its table writes every path out
 * @returns {string} `METHOD path`
 */
const routeOf = (op, full) =>
  `${op.method} ${underV1(op) && !full ? op.path.slice(V1.length) : op.path}`;

/**
 * Escapes a table cell.
 *
 * @param {string} text - The cell's text
 * @returns {string} The text, safe inside a table
 */
const cell = text => text.replaceAll('|', String.raw`\|`);

/**
 * A Markdown table with aligned columns, as the formatter writes them.
 *
 * @param {string[]} header - The column names
 * @param {string[][]} rows - The rows
 * @returns {string} The table
 */
export const markdownTable = (header, rows) => {
  const widths = header.map((name, column) =>
    Math.max(3, name.length, ...rows.map(row => (row[column] ?? '').length))
  );
  /**
   * One row with its cells padded.
   *
   * @param {string[]} cells - The cells
   * @returns {string} The row
   */
  const line = cells =>
    `| ${cells.map((text, column) => text.padEnd(widths[column] ?? 0)).join(' | ')} |`;

  return [
    line(header),
    line(widths.map(width => '-'.repeat(width))),
    ...rows.map(line),
  ].join('\n');
};

/**
 * The route index of `docs/api.md`: one table per reference section.
 *
 * @returns {string} The Markdown between the markers
 */
export const renderRouteIndex = () =>
  TAGS.flatMap(tag => {
    const ops = OPERATIONS.filter(op => op.tag === tag.name && !op.hidden);

    if (ops.length === 0) {
      return [];
    }

    const full = !ops.every(underV1);
    const rows = ops.map(op => [
      cell(`\`${routeOf(op, full)}\``),
      cell(whoLabel(op)),
      cell(op.experimental ? `${op.summary} (experimental)` : op.summary),
    ]);

    return [
      `### ${tag.name}`,
      tag.description,
      markdownTable(['Route', 'Who', 'What'], rows),
    ];
  }).join('\n\n');

/**
 * Puts the generated index between the markers of a page.
 *
 * @param {string} page - The page's text
 * @param {string} index - The index
 * @returns {string} The page with the index in place
 */
export const withRouteIndex = (page, index) => {
  const start = page.indexOf(INDEX_START);
  const end = page.indexOf(INDEX_END);

  if (start === -1 || end < start) {
    throw new Error(
      `${API_PAGE} lacks the ${INDEX_START} and ${INDEX_END} markers`
    );
  }

  return `${page.slice(0, start + INDEX_START.length)}\n\n${index}\n\n${page.slice(end)}`;
};

/**
 * Writes the OpenAPI document and the route index of a checkout.
 *
 * @param {string} root - The repository
 * @param {boolean} [check] - Compare without writing
 * @returns {Promise<void>}
 */
export const writeApiFiles = async (root, check = false) => {
  const documentPath = join(root, DOCUMENT_FILE);
  const pagePath = join(root, API_PAGE);
  const page = await readFile(pagePath, 'utf8');

  if (check) {
    const document = await readFile(documentPath, 'utf8');
    if (
      document !== renderDocument() ||
      page !== withRouteIndex(page, renderRouteIndex())
    ) {
      throw new Error('Generated API docs are stale. Run npm run docs:api');
    }
    return;
  }
  await mkdir(dirname(documentPath), { recursive: true });
  await writeFile(documentPath, renderDocument());
  await writeFile(pagePath, withRouteIndex(page, renderRouteIndex()));
};
