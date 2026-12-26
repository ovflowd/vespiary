import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { BODY_LIMIT, RATE_LIMIT } from '#api/constants.mjs';
import { INFO_DESCRIPTION } from '#api/openapi/about.mjs';
import { OPERATIONS } from '#api/openapi/operations/index.mjs';
import { mergePatch } from '#config/merge-patch.mjs';
import { defaultSettings, SECTION_SCHEMAS } from '#config/settings.mjs';
import {
  API_PAGE,
  DOCUMENT_FILE,
  renderDocument,
  renderRouteIndex,
  withRouteIndex,
} from '#scripts/docs/api.mjs';
import { codeBlocksOf } from '#scripts/docs/markdown.mjs';
import { readText } from '#test/repo.mjs';

/** @import { Operation } from '#api/openapi/types.d.ts' */

const STALE = 'out of date: run node --run docs:api';

/**
 * Splits a shell command into words, as the shell would for these examples:
 * single and double quotes, and backslashes at line ends already joined.
 *
 * @param {string} command - The command
 * @returns {string[]} Its words
 */
const shellWords = command =>
  [...command.matchAll(/'([^']*)'|"((?:[^"\\]|\\.)*)"|(\S+)/g)].map(
    match => match[1] ?? match[2] ?? match[3] ?? ''
  );

/**
 * The `curl` commands of a page's `sh` blocks, one per command.
 *
 * @param {string} markdown - The page
 * @returns {string[][]} The words of each command
 */
const curlCommands = markdown =>
  codeBlocksOf(markdown)
    .filter(block => block.lang === 'sh')
    .flatMap(block => block.code.replaceAll('\\\n', ' ').split('\n'))
    .map(line => shellWords(line.split(' | ')[0] ?? ''))
    .filter(words => words[0] === 'curl');

/**
 * What a `curl` command asks for: its method, path and body.
 *
 * @param {string[]} words - The command's words
 * @returns {{ method: string, path: string, body: string | undefined }} The
 * request
 */
const requestOf = words => {
  /**
   * @param {string[]} names
   * @returns {string | undefined}
   */
  const flag = names => {
    const index = words.findIndex(word => names.includes(word));

    return index === -1 ? undefined : words[index + 1];
  };
  const body = flag(['-d', '--data', '--data-raw']);
  const url = new URL(words.find(word => /^https?:\/\//.test(word)) ?? '');

  return {
    method: flag(['-X', '--request']) ?? (body === undefined ? 'GET' : 'POST'),
    path: url.pathname,
    body,
  };
};

/**
 * The operation a request reaches, matching path parameters.
 *
 * @param {{ method: string, path: string }} request - The request
 * @returns {Operation | undefined} The operation
 */
const operationOf = ({ method, path }) =>
  OPERATIONS.find(
    op =>
      op.method === method &&
      new RegExp(`^${op.path.replaceAll(/:\w+/g, '[^/]+')}$`).test(path)
  );

/**
 * Checks that a settings example leaves its section valid: the route takes
 * any object, the section's schema does not.
 *
 * @param {string} path - `/api/v1/settings/<section>`
 * @param {string | undefined} body - The merge patch
 */
const assertSectionPatch = (path, body) => {
  const section = /** @type {keyof typeof SECTION_SCHEMAS} */ (
    path.split('/').at(-1)
  );
  const current = defaultSettings()[section];

  assert.ok(section in SECTION_SCHEMAS, path);
  SECTION_SCHEMAS[section].parse(mergePatch(current, JSON.parse(body ?? '{}')));
};

describe('the API reference', () => {
  it(`${DOCUMENT_FILE} is the document the code builds`, async () => {
    const committed = await readText(DOCUMENT_FILE);

    assert.ok(committed === renderDocument(), `${DOCUMENT_FILE} is ${STALE}`);
  });

  it(`the route tables of ${API_PAGE} are the ones the code builds`, async () => {
    const page = await readText(API_PAGE);

    assert.ok(
      page === withRouteIndex(page, renderRouteIndex()),
      `${API_PAGE} is ${STALE}`
    );
  });

  it(`${API_PAGE} and the reference state the limits the server sets`, async () => {
    const page = await readText(API_PAGE);
    const limits = [
      `${RATE_LIMIT.max} requests a minute`,
      `${BODY_LIMIT / 1024 / 1024} MiB`,
    ];

    // Both say "a minute".
    assert.equal(RATE_LIMIT.timeWindow, '1 minute');

    for (const text of [page.replaceAll('\n', ' '), INFO_DESCRIPTION]) {
      for (const limit of limits) {
        assert.ok(text.includes(limit), `${limit} is not there`);
      }
    }
  });

  it(`every curl example of ${API_PAGE} reaches a route, with a body it takes`, async () => {
    const page = await readText(API_PAGE);
    const commands = curlCommands(page);

    assert.ok(commands.length >= 5, `found ${commands.length} examples`);

    for (const words of commands) {
      const request = requestOf(words);
      const op = operationOf(request);

      assert.ok(op, `no route for ${request.method} ${request.path}`);

      if (request.body !== undefined) {
        assert.ok(op.body && typeof op.body !== 'string', op.id);
        op.body.parse(JSON.parse(request.body));
      }

      if (op.id === 'patchSettingsSection') {
        assertSectionPatch(request.path, request.body);
      }
    }
  });
});
