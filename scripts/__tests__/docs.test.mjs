import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import {
  mkdir,
  mkdtempDisposable,
  readFile,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { promisify } from 'node:util';

import { READ_ROLES } from '#api/constants.mjs';
import {
  INDEX_END,
  INDEX_START,
  markdownTable,
  renderDocument,
  renderRouteIndex,
  whoLabel,
  withRouteIndex,
  writeApiFiles,
} from '#scripts/docs/api.mjs';
import {
  anchorsOf,
  codeBlocksOf,
  linksOf,
  pageSummaryOf,
  plainText,
} from '#scripts/docs/markdown.mjs';
import { navOf } from '#scripts/docs/nav.mjs';
import {
  brokenLinks,
  outputOf,
  renderMarkdown,
  siteHref,
} from '#scripts/docs/site.mjs';
import { ROOT } from '#test/repo.mjs';

/** @import { Operation } from '#api/openapi/types.d.ts' */

const run = promisify(execFile);

/**
 * An operation with only what the labels read.
 *
 * @param {Partial<Operation>} fields - Its roles and flags
 * @returns {Operation} The operation
 */
const op = fields =>
  /** @type {Operation} */ ({
    method: 'GET',
    path: '/x',
    roles: [],
    ...fields,
  });

describe('the Markdown helpers', () => {
  it("number repeated headings as GitHub does, and ignore code's", () => {
    const text = '# A\n\n## Usage\n\n```sh\n# not a heading\n```\n\n## Usage\n';

    assert.deepEqual([...anchorsOf(text)], ['a', 'usage', 'usage-1']);
  });

  it('find links outside code, and code blocks with their language', () => {
    const text = 'See [a](a.md#x) and `[b](b.md)`.\n\n```yaml\nk: v\n```\n';

    assert.deepEqual(linksOf(text), [['a.md#x', 1]]);
    assert.deepEqual(codeBlocksOf(text), [
      { lang: 'yaml', code: 'k: v', line: 3 },
    ]);
  });

  it("read a page's title and description, and nothing that is not a paragraph", () => {
    assert.deepEqual(pageSummaryOf('# T\n\nOne\ntwo.\n\n## S\n'), {
      title: 'T',
      description: 'One two.',
    });
    assert.equal(pageSummaryOf('# T\n\n- a list\n').description, null);
    assert.equal(plainText('The [`x`](x.md) **y**'), 'The x y');
  });

  it("read the index's sections and their top-level links", () => {
    const nav = navOf('# I\n\n## A\n\n- [One](one.md): x\n  - [Sub](sub.md)\n');

    assert.deepEqual(nav, [
      { title: 'A', items: [{ title: 'One', href: 'one.md' }] },
    ]);
  });
});

describe('the API page generator', () => {
  it('labels who may call a route as the route tables do', () => {
    assert.equal(whoLabel(op({})), 'anyone');
    assert.equal(whoLabel(op({ roles: ['admin'] })), 'admin');
    assert.equal(
      whoLabel(op({ roles: ['admin'], own: true })),
      'admin, any session for its own'
    );
    assert.equal(
      whoLabel(op({ roles: [...READ_ROLES, 'agent'] })),
      'read, agent'
    );
    assert.equal(
      whoLabel(op({ roles: ['admin', 'orchestrator', 'observer'] })),
      'orchestrator, observer'
    );
    assert.equal(whoLabel(op({ roles: ['node'] })), 'node');
    assert.equal(
      whoLabel(op({ roles: READ_ROLES, loopback: true })),
      'read, loopback'
    );
  });

  it('writes paths relative to /api/v1, except in a section with routes outside it', () => {
    const index = renderRouteIndex();

    assert.ok(index.includes('| `GET /status` '));
    assert.ok(index.includes('| `POST /mcp` '));
    assert.ok(index.includes('| `GET /api/v1/mcp/clients` '));
  });

  it('aligns tables the way the formatter does', () => {
    assert.equal(
      markdownTable(['A', 'Bee'], [['x', 'y']]),
      '| A   | Bee |\n| --- | --- |\n| x   | y   |'
    );
  });

  it('writes the document and the route tables into a checkout', async () => {
    await using root = await mkdtempDisposable(join(tmpdir(), 'docs-api-'));

    await mkdir(join(root.path, 'docs'));
    await writeFile(
      join(root.path, 'docs', 'api.md'),
      `# API\n\n${INDEX_START}\nstale placeholder\n${INDEX_END}\n`
    );
    await writeApiFiles(root.path);

    const page = await readFile(join(root.path, 'docs', 'api.md'), 'utf8');
    const document = await readFile(
      join(root.path, 'docs', 'api', 'openapi.json'),
      'utf8'
    );

    assert.equal(document, renderDocument());
    assert.ok(page.includes(renderRouteIndex()));
    assert.ok(!page.includes('stale placeholder'));
    assert.throws(() => withRouteIndex('# API\n', 'x'), /markers/);
  });
});

describe('the docs site', () => {
  it('points links at the pages, files and GitHub', () => {
    assert.equal(outputOf('README.md'), 'index.html');
    assert.equal(outputOf('deployment/docker.md'), 'deployment/docker.html');
    assert.equal(siteHref('cli.md', 'api.md#routes'), 'api.html#routes');
    assert.equal(
      siteHref('deployment/docker.md', '../security.md#limits'),
      '../security.html#limits'
    );
    assert.equal(siteHref('README.md', 'README.md'), 'index.html');
    assert.equal(
      siteHref('README.md', '../CONTRIBUTING.md#releasing'),
      'https://github.com/ovflowd/vespiary/blob/main/CONTRIBUTING.md#releasing'
    );
    assert.equal(siteHref('cli.md', '#git'), '#git');
    assert.equal(siteHref('cli.md', 'https://x.test/'), 'https://x.test/');
  });

  it("renders GitHub's anchors, alerts and tables", () => {
    const { html, ids } = renderMarkdown(
      'a.md',
      '# A `b`\n\n## C\n\n## C\n\n> [!WARNING]\n> Careful.\n\n| x |\n| - |\n| 1 |\n'
    );

    assert.deepEqual([...ids], ['a-b', 'c', 'c-1']);
    // The link to a heading sits beside it, so the heading's name is its
    // text alone.
    assert.match(
      html,
      /<div class="heading"><h2 id="c-1">C<\/h2><a class="anchor" href="#c-1" aria-label="Link to this section: C">#<\/a><\/div>/
    );
    assert.match(html, /<div class="alert alert-warning">/);
    assert.match(html, /Careful\./);
    assert.doesNotMatch(html, /\[!WARNING\]/);
    // A wide table scrolls in its box and stays a table.
    assert.match(html, /<div class="table"><table>\n<thead>/);
  });

  it('keeps the heading an anchor jumps to clear of the sticky header', async () => {
    const css = await readFile(
      join(ROOT, 'scripts', 'docs', 'site.css'),
      'utf8'
    );
    const rule = (/** @type {string} */ selector) =>
      new RegExp(`(^|\\n)${selector} \\{[^}]*\\}`).exec(css)?.[0] ?? '';

    assert.match(rule(String.raw`\.top`), /position: sticky/);
    assert.match(rule(String.raw`\.top`), /min-height: var\(--header\)/);
    assert.match(
      rule('html'),
      /scroll-padding-top: calc\(var\(--header\) \+ [\d.]+rem\)/
    );
  });

  it('finds links that lead nowhere', () => {
    const built = new Map([
      ['index.html', { html: '<a href="a.html#x">', ids: new Set() }],
      [
        'a.html',
        {
          html: '<a href="b.png"><a href="#y"><a href="index.html">',
          ids: new Set(['x']),
        },
      ],
    ]);

    assert.deepEqual(brokenLinks(built, new Set()), [
      'a.html: b.png does not exist',
      'a.html: #y has no such heading',
    ]);
  });

  it('builds from the command line', async () => {
    await using out = await mkdtempDisposable(join(tmpdir(), 'docs-site-'));
    const script = join(ROOT, 'scripts', 'docs.mjs');
    const { stdout } = await run(process.execPath, [script, 'site', out.path]);
    const index = await readFile(join(out.path, 'index.html'), 'utf8');
    const usage = await run(process.execPath, [script]).catch(error => error);

    assert.match(stdout, /^built \d+ pages\n$/);
    // A skip link first, and the content before the sidebar.
    assert.match(index, /<body>\n<a class="skip" href="#content">/);
    assert.ok(index.indexOf('id="content"') < index.indexOf('class="sidebar"'));
    assert.match(
      index,
      /<title>Vespiary documentation · Vespiary docs<\/title>/
    );
    assert.equal(usage.code, 2);

    const reference = await readFile(
      join(out.path, 'api', 'index.html'),
      'utf8'
    );
    const license = await readFile(
      join(out.path, 'static', 'redoc.LICENSE.txt'),
      'utf8'
    );

    assert.match(reference, /<noscript>.+href="openapi\.json"/);
    // Redoc's license travels with the copy the site publishes.
    assert.match(license, /^The MIT License/);
  });
});
