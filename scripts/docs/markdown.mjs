/**
 * What the docs tooling reads from Markdown: GitHub's heading anchors, the
 * links outside code, the code blocks, and a page's title and description.
 * The link check, the docs tests and the site build share these, so a link
 * that works on GitHub works on the site too.
 */

const FENCE = /^\s*```/;

const HEADING = /^(#{1,6})\s+(.+?)\s*#*\s*$/;

/**
 * Turns heading text into GitHub's anchor: lower case, punctuation dropped,
 * spaces to hyphens. Repeats are numbered by `anchorsOf`.
 *
 * @param {string} text - The heading text, Markdown included
 * @returns {string} The anchor, before numbering
 */
export const slugOf = text =>
  text
    .replaceAll(/<[^>]+>/g, '')
    .toLowerCase()
    .replaceAll(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, '')
    .replaceAll(' ', '-');

/**
 * Lists a document's lines with whether each is inside a fenced code block;
 * the fence lines themselves count as code.
 *
 * @param {string} markdown - The document
 * @returns {{ line: string, number: number, code: boolean }[]} The lines
 */
const linesOf = markdown => {
  let fenced = false;

  return markdown.split('\n').map((line, index) => {
    const fence = FENCE.test(line);

    if (fence) {
      fenced = !fenced;
    }

    return { line, number: index + 1, code: fence || fenced };
  });
};

/**
 * The headings of a document, outside code.
 *
 * @param {string} markdown - The document
 * @returns {{ level: number, text: string, anchor: string, line: number }[]}
 * Each heading with its numbered anchor
 */
export const headingsOf = markdown => {
  /** @type {Map<string, number>} */
  const seen = new Map();

  return linesOf(markdown).flatMap(({ line, number, code }) => {
    const match = code ? null : HEADING.exec(line);

    if (!match) {
      return [];
    }

    const text = match[2] ?? '';
    const base = slugOf(text);
    const count = seen.get(base) ?? 0;

    seen.set(base, count + 1);

    return [
      {
        level: (match[1] ?? '').length,
        text,
        anchor: count === 0 ? base : `${base}-${count}`,
        line: number,
      },
    ];
  });
};

/**
 * Every anchor a link may point at.
 *
 * @param {string} markdown - The document
 * @returns {Set<string>} The anchors
 */
export const anchorsOf = markdown =>
  new Set(headingsOf(markdown).map(heading => heading.anchor));

/**
 * The Markdown links and images outside code, inline code included.
 *
 * @param {string} markdown - The document
 * @returns {[string, number][]} Each target with its 1-based line
 */
export const linksOf = markdown =>
  linesOf(markdown).flatMap(({ line, number, code }) => {
    if (code) {
      return [];
    }

    const prose = line.replaceAll(/`[^`]*`/g, '');

    return [...prose.matchAll(/\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)].map(
      match => /** @type {[string, number]} */ ([match[1] ?? '', number])
    );
  });

/**
 * The fenced code blocks of a document.
 *
 * @param {string} markdown - The document
 * @returns {{ lang: string, code: string, line: number }[]} Each block's
 * language, text and opening line
 */
export const codeBlocksOf = markdown => {
  /** @type {{ lang: string, code: string, line: number }[]} */
  const blocks = [];
  /** @type {{ lang: string, lines: string[], line: number } | null} */
  let open = null;

  for (const [index, line] of markdown.split('\n').entries()) {
    const fence = /^\s*```\s*([\w-]*)/.exec(line);

    if (fence && !open) {
      open = { lang: fence[1] ?? '', lines: [], line: index + 1 };
    } else if (fence && open) {
      blocks.push({
        lang: open.lang,
        code: open.lines.join('\n'),
        line: open.line,
      });
      open = null;
    } else if (open) {
      open.lines.push(line);
    }
  }

  return blocks;
};

/**
 * Inline Markdown as plain text: links become their text, and code and
 * emphasis marks go.
 *
 * @param {string} markdown - A line or paragraph
 * @returns {string} The text
 */
export const plainText = markdown =>
  markdown
    .replaceAll(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replaceAll(/[`*]/g, '')
    .replaceAll(/\s+/g, ' ')
    .trim();

/**
 * A page's title (its H1) and description (the paragraph after it), as the
 * index and the site show them.
 *
 * @param {string} markdown - The page
 * @returns {{ title: string | null, description: string | null }} Both, or
 * null when the page lacks one
 */
export const pageSummaryOf = markdown => {
  const lines = markdown.split('\n');
  const title = /^# (.+)$/.exec(lines[0] ?? '')?.[1] ?? null;
  const start = lines.findIndex((line, index) => index > 0 && line.trim());
  const first = lines[start] ?? '';

  if (start === -1 || /^(#|[-*+] |\d+\. |\||```|>|<|!\[)/.test(first)) {
    return { title, description: null };
  }

  const end = lines.findIndex((line, index) => index > start && !line.trim());
  const paragraph = lines.slice(start, end === -1 ? undefined : end);

  return { title, description: paragraph.join(' ').trim() };
};
