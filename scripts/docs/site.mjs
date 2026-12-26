import { cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, posix } from 'node:path';

import { Marked, Renderer } from 'marked';

import { uniqueHeadingId } from '#web/components/markdown/heading-id.mjs';

import { DOCUMENT_FILE } from './api.mjs';
import { pageSummaryOf, plainText, slugOf } from './markdown.mjs';
import { navOf } from './nav.mjs';

/** @import { Tokens } from 'marked' */
/** @import { NavSection } from './nav.mjs' */

/** Where links out of the docs go: the file on GitHub. */
const REPO = 'https://github.com/ovflowd/vespiary';

/** The site's own files, under the output folder. */
const STATIC = 'static';

/** The vendored Redoc files the site copies, and their names there. */
const REDOC_FILES = /** @type {const} */ ([
  ['redoc.standalone.js', 'redoc.standalone.js'],
  ['LICENSE', 'redoc.LICENSE.txt'],
]);

const ALERTS = /^<p>\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*/;

/**
 * Escapes text for HTML.
 *
 * @param {string} text - The text
 * @returns {string} The escaped text
 */
const escapeHtml = text =>
  text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');

/**
 * The page a docs file becomes: `README.md` the folder's index, any other
 * `.md` its `.html`.
 *
 * @param {string} page - The path below `docs/`
 * @returns {string} The output path
 */
export const outputOf = page =>
  page.endsWith('README.md')
    ? page.replace(/README\.md$/, 'index.html')
    : page.replace(/\.md$/, '.html');

/**
 * Rewrites a link of a docs page for the site: to the page it becomes, to a
 * file the site copies, or else to the file on GitHub.
 *
 * @param {string} page - The linking page, below `docs/`
 * @param {string} href - The link as written
 * @returns {string} The link on the site
 */
export const siteHref = (page, href) => {
  if (/^([a-z]+:|#)/i.test(href)) {
    return href;
  }

  const [path = '', anchor] = href.split('#');
  const target = posix.normalize(posix.join('docs', posix.dirname(page), path));
  const suffix = anchor === undefined ? '' : `#${anchor}`;

  if (!target.startsWith('docs/') || target.startsWith('docs/__tests__')) {
    return `${REPO}/blob/main/${target}${suffix}`;
  }

  const inside = target.slice('docs/'.length);
  const output = inside.endsWith('.md') ? outputOf(inside) : inside;

  return `${posix.relative(posix.dirname(page), output) || posix.basename(output)}${suffix}`;
};

/**
 * Renders one page's Markdown: GitHub's heading anchors, links rewritten for
 * the site, and GitHub's alerts as boxes.
 *
 * @param {string} page - The page, below `docs/`
 * @param {string} markdown - Its text
 * @returns {{ html: string, ids: Set<string> }} The HTML and its anchors
 */
export const renderMarkdown = (page, markdown) => {
  /** @type {Map<string, number>} */
  const seen = new Map();
  /** @type {Set<string>} */
  const ids = new Set();
  const marked = new Marked({
    gfm: true,
    renderer: {
      /**
       * A heading with GitHub's anchor, numbered when it repeats, and a
       * small link to it beside the heading rather than inside, so a screen
       * reader names the heading by its text alone.
       *
       * @param {Tokens.Heading} token - The heading
       * @returns {string} The HTML
       */
      heading({ tokens, depth, text }) {
        const id = uniqueHeadingId(seen, slugOf(text), 1);
        const label = escapeHtml(`Link to this section: ${plainText(text)}`);

        ids.add(id);

        return `<div class="heading"><h${depth} id="${id}">${this.parser.parseInline(tokens)}</h${depth}><a class="anchor" href="#${id}" aria-label="${label}">#</a></div>\n`;
      },
      /**
       * A table in a box that scrolls sideways, so the table itself keeps
       * its table semantics.
       *
       * @param {Tokens.Table} token - The table
       * @returns {string} The HTML
       */
      table(token) {
        return `<div class="table">${Renderer.prototype.table.call(this, token)}</div>\n`;
      },
      /**
       * A link, pointed at the site's copy of its target.
       *
       * @param {Tokens.Link} token - The link
       * @returns {string} The HTML
       */
      link({ href, title, tokens }) {
        const titled = title ? ` title="${escapeHtml(title)}"` : '';

        return `<a href="${escapeHtml(siteHref(page, href))}"${titled}>${this.parser.parseInline(tokens)}</a>`;
      },
      /**
       * A quote, or a GitHub alert (`> [!WARNING]`) as a box.
       *
       * @param {Tokens.Blockquote} token - The quote
       * @returns {string} The HTML
       */
      blockquote({ tokens }) {
        const body = this.parser.parse(tokens);
        const alert = ALERTS.exec(body);

        if (!alert) {
          return `<blockquote>\n${body}</blockquote>\n`;
        }

        const kind = (alert[1] ?? '').toLowerCase();

        return `<div class="alert alert-${kind}"><p class="alert-title">${kind}</p>\n<p>${body.slice(alert[0].length)}</div>\n`;
      },
    },
  });

  return { html: /** @type {string} */ (marked.parse(markdown)), ids };
};

/**
 * The sidebar, with the current page marked.
 *
 * @param {NavSection[]} nav - The sections
 * @param {string} page - The current page, below `docs/`
 * @returns {string} The HTML
 */
const sidebarOf = (nav, page) =>
  nav
    .map(section => {
      const items = section.items.map(item => {
        const href = siteHref('README.md', item.href);
        const target = posix.relative(posix.dirname(page), href) || href;
        const current = outputOf(page) === href ? ' aria-current="page"' : '';

        return `<li><a href="${escapeHtml(href.startsWith('http') ? href : target)}"${current}>${escapeHtml(item.title)}</a></li>`;
      });

      return `<h2>${escapeHtml(section.title)}</h2><ul>${items.join('')}</ul>`;
    })
    .join('');

/**
 * A whole page of the site. The sidebar comes after the content, so a
 * narrow screen and a screen reader reach the page first; on a wide screen
 * the stylesheet puts it on the left.
 *
 * @param {{ page: string, html: string, nav: NavSection[], markdown: string }}
 * parts - The page, its rendered body, the sidebar and its Markdown
 * @returns {string} The HTML document
 */
const documentOf = ({ page, html, nav, markdown }) => {
  const { title, description } = pageSummaryOf(markdown);
  const root = posix.relative(posix.dirname(page), '.') || '.';

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(plainText(title ?? 'Vespiary'))} · Vespiary docs</title>
<meta name="description" content="${escapeHtml(plainText(description ?? ''))}">
<link rel="stylesheet" href="${root}/${STATIC}/site.css">
<link rel="icon" href="${root}/${STATIC}/favicon.svg">
</head>
<body>
<a class="skip" href="#content">Skip to content</a>
<header class="top"><a class="brand" href="${root}/index.html">Vespiary docs</a><a href="${root}/api/">API reference</a><a href="${REPO}">GitHub</a></header>
<div class="layout">
<main class="content" id="content" tabindex="-1">
${html}
<footer><a href="${REPO}/blob/main/docs/${page}">Edit this page on GitHub</a></footer>
</main>
<nav class="sidebar" aria-label="Docs">${sidebarOf(nav, page)}</nav>
</div>
</body>
</html>
`;
};

/**
 * The Redoc page of the API reference and its script.
 *
 * @returns {{ page: string, script: string }} The HTML and the module
 */
const referenceFiles = () => ({
  page: `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>API reference · Vespiary docs</title>
<link rel="icon" href="../${STATIC}/favicon.svg">
</head>
<body>
<div id="reference"></div>
<noscript><p>The API reference needs JavaScript. The <a href="openapi.json">OpenAPI document</a> has the same content.</p></noscript>
<script type="module" src="reference.mjs"></script>
</body>
</html>
`,
  script: `import { init } from '../${STATIC}/redoc.standalone.js';

init('openapi.json', { disableTelemetry: true, router: 'hash' }, document.getElementById('reference'));
`,
});

/**
 * Lists the Markdown pages below a folder, as paths below it.
 *
 * @param {string} dir - The docs folder
 * @returns {Promise<string[]>} The pages, sorted
 */
const pagesIn = async dir => {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });

  return entries
    .filter(entry => entry.isFile() && entry.name.endsWith('.md'))
    .map(entry =>
      posix.join(
        ...posix
          .relative(dir, join(entry.parentPath, entry.name))
          .split(/[\\/]/)
      )
    )
    .filter(page => !page.startsWith('__tests__/'))
    .toSorted();
};

/**
 * Checks a local target relative to the page that links to it.
 *
 * @param {Parameters<typeof brokenLinks>[0]} built - Pages and their anchors
 * @param {Set<string>} files - Every other file of the site
 * @param {string} output - Output path of the linking page
 * @param {string} href - Link from that page
 * @returns {string | undefined} The problem, if any
 */
const linkProblem = (built, files, output, href) => {
  if (/^[a-z]+:/i.test(href)) {
    return;
  }

  const [path = '', anchor] = href.split('#');
  const target = path
    ? posix.normalize(posix.join(posix.dirname(output), path))
    : output;
  const page = built.get(target.endsWith('/') ? `${target}index.html` : target);

  if (!page && !files.has(target.replace(/\/$/, ''))) {
    return `${output}: ${href} does not exist`;
  }
  if (page && anchor && !page.ids.has(anchor)) {
    return `${output}: ${href} has no such heading`;
  }
};

/**
 * Checks every local link of the built pages: the file must be there, and
 * its anchor too when the target is a page.
 *
 * @param {Map<string, { html: string, ids: Set<string> }>} built - Each
 * output page with its HTML and anchors
 * @param {Set<string>} files - Every other file of the site
 * @returns {string[]} The broken links
 */
export const brokenLinks = (built, files) => {
  /** @type {string[]} */
  const problems = [];

  for (const [output, { html }] of built) {
    for (const [, href = ''] of html.matchAll(/href="([^"]+)"/g)) {
      const problem = linkProblem(built, files, output, href);
      if (problem) {
        problems.push(problem);
      }
    }
  }

  return problems;
};

/**
 * Builds the docs site: every page of `docs/` with the sidebar of
 * `docs/README.md`, its assets, and the API reference rendered by the
 * vendored Redoc. Fails on a link that leads nowhere on the site.
 *
 * @param {{ root: string, out: string }} where - The repository and the
 * output folder, which is emptied first
 * @returns {Promise<number>} How many pages it wrote
 */
export const buildSite = async ({ root, out }) => {
  const docs = join(root, 'docs');
  const index = await readFile(join(docs, 'README.md'), 'utf8');
  const nav = navOf(index);
  const pages = await pagesIn(docs);
  /** @type {Map<string, { html: string, ids: Set<string> }>} */
  const built = new Map();

  await rm(out, { recursive: true, force: true });
  await mkdir(join(out, STATIC), { recursive: true });

  for (const page of pages) {
    const markdown = await readFile(join(docs, page), 'utf8');
    const { html, ids } = renderMarkdown(page, markdown);
    const output = outputOf(page);

    built.set(output, { html, ids });
    await mkdir(dirname(join(out, output)), { recursive: true });
    await writeFile(
      join(out, output),
      documentOf({ page, html, nav, markdown })
    );
  }

  await writeStatic(root, out);

  const assets = await assetsIn(docs);
  const files = new Set([
    'api',
    'api/openapi.json',
    `${STATIC}/site.css`,
    `${STATIC}/favicon.svg`,
    ...REDOC_FILES.map(([, copy]) => `${STATIC}/${copy}`),
    ...assets,
  ]);
  const problems = brokenLinks(built, files);

  if (problems.length > 0) {
    throw new Error(`broken links on the site:\n${problems.join('\n')}`);
  }

  return pages.length;
};

/**
 * Lists the files below `docs/assets`, as site paths.
 *
 * @param {string} docs - The docs folder
 * @returns {Promise<string[]>} The paths
 */
const assetsIn = async docs => {
  const entries = await readdir(join(docs, 'assets'), {
    recursive: true,
    withFileTypes: true,
  });

  return entries
    .filter(entry => entry.isFile())
    .map(entry =>
      posix.join(
        ...posix
          .relative(docs, join(entry.parentPath, entry.name))
          .split(/[\\/]/)
      )
    );
};

/**
 * Copies the docs' assets and the site's own files, and writes the API
 * reference with the committed OpenAPI document, which the tests keep in
 * step with the code.
 *
 * @param {string} root - The repository
 * @param {string} out - The output folder
 * @returns {Promise<void>}
 */
const writeStatic = async (root, out) => {
  const reference = referenceFiles();

  await cp(join(root, 'docs', 'assets'), join(out, 'assets'), {
    recursive: true,
  });
  await cp(
    join(import.meta.dirname, 'site.css'),
    join(out, STATIC, 'site.css')
  );
  await cp(join(root, 'web', 'favicon.svg'), join(out, STATIC, 'favicon.svg'));
  // Redoc's MIT license goes with every copy of it.
  for (const [file, copy] of REDOC_FILES) {
    await cp(
      join(root, 'web', 'vendor', 'redoc', file),
      join(out, STATIC, copy)
    );
  }

  await mkdir(join(out, 'api'), { recursive: true });
  await writeFile(join(out, 'api', 'index.html'), reference.page);
  await writeFile(join(out, 'api', 'reference.mjs'), reference.script);
  await cp(join(root, DOCUMENT_FILE), join(out, 'api', 'openapi.json'));
  await writeFile(join(out, '.nojekyll'), '');
};
