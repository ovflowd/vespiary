import { REPO_BASE_DEPTH } from './constants.mjs';

/** @import { PlatformName } from './types.d.ts' */
/**
 * Outgoing text styling. Agents write plain Markdown; every message is restyled
 * for the platform it goes to. Code spans and fenced blocks are never restyled,
 * only escaped where the platform's markup needs it (Telegram HTML, Slack's
 * `<...>` controls).
 */

const CODE = /(```[\s\S]*?```|`[^`\n]*`)/;
const OPTION = /(?:(?<=\s)|^)([A-D])\)\s/g;
// Also after a bracket, which rendering a link takes away.
const OPTION_MARK = /(?<![^\s[])([A-D])\)(?!\S)/g;
const WORD = '[\\p{L}\\p{N}_]';
const HEADING = /^#{1,6}[ \t]+(.+?)[ \t]*$/gm;
const STAR_BULLET = /^([ \t]*)\*[ \t]+(?=\S)/gm;
const DOUBLE_STAR = /\*\*(.+?)\*\*/g;
const DOUBLE_UNDERSCORE = new RegExp(`(?<!${WORD})__(.+?)__(?!${WORD})`, 'gu');
const STRIKE = /~~(.+?)~~/g;
const LINK = /\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)/g;
const ISSUE_REFERENCE =
  /(?<![\w/&#])([A-Za-z][\w.-]*)?#(\d{1,6})\b(?![\w-])(?! ?https?:\/\/)/g;

/**
 * Applies `fn` to the parts of `text` outside fenced blocks and code spans,
 * and `code` to the code parts.
 *
 * @param {string} text - Markdown text
 * @param {(part: string) => string} fn - Restyles prose
 * @param {(part: string) => string} [code] - Restyles code; kept as is by
 * default
 * @returns {string} The text with both kinds of part transformed
 */
const outsideCode = (text, fn, code = part => part) =>
  text
    .split(CODE)
    .map((part, index) => (index % 2 ? code(part) : fn(part)))
    .join('');

/**
 * @param {string} text - Words somebody else had a part in
 * @returns {string} Them, so that none of it is spelled out as a list of
 * options, each on a line of its own
 */
export const unlisted = text => text.replaceAll(OPTION_MARK, '$1 )');

/**
 * Puts each option of a one-line "A) one B) two" list on its own line, the
 * letter emphasized.
 *
 * @param {string} line - One line of text
 * @param {(label: string) => string} emphasize - Marks up a letter label
 * @returns {string} The line, or the list it spelled out
 */
const optionLine = (line, emphasize) => {
  const letters = [...line.matchAll(OPTION)].map(match => match[1]);

  // A backtick outside code is left of a quote that was cut open.
  if (letters.length < 2 || letters[0] !== 'A' || line.includes('`')) {
    return line;
  }

  return line
    .replaceAll(OPTION, match => `\n${match}`)
    .replaceAll(/[ \t]+(?=\n)/g, '')
    .replace(/^\n+/, '')
    .replaceAll(
      /\n([A-D])\)\s/g,
      (_match, letter) => `\n- ${emphasize(`${letter})`)} `
    )
    .replace(
      /^([A-D])\)\s/,
      (_match, letter) => `- ${emphasize(`${letter})`)} `
    );
};

/**
 * Turns "Options: A) one B) two" lines into one option per line.
 *
 * @param {string} text - Text that may hold option lists
 * @param {(label: string) => string} emphasize - Marks up a letter label
 * @returns {string} The text with every option list spelled out
 */
const optionList = (text, emphasize) =>
  text
    .split('\n')
    .map(line => optionLine(line, emphasize))
    .join('\n');

/**
 * Applies the Markdown to `*bold*` dialect steps WhatsApp and Slack share.
 *
 * @param {string} text - Markdown prose
 * @param {(label: string, url: string) => string} link - Renders a link
 * @returns {string} The prose in the star dialect
 */
const starMarkup = (text, link) =>
  text
    .replaceAll(HEADING, '*$1*')
    .replaceAll(DOUBLE_STAR, '*$1*')
    .replaceAll(DOUBLE_UNDERSCORE, '_$1_')
    .replaceAll(STRIKE, '~$1~')
    .replaceAll(LINK, (_match, label, url) => link(label, url))
    .replaceAll(STAR_BULLET, '$1- ');

/**
 * Appends issue links: `#32` becomes `#32 <base>32` when a link base such as
 * https://github.com/ORG/REPO/issues/ is configured. `repo#7` of the same repo
 * is linked too; other repos, anchors and HTML entities are left alone.
 *
 * @param {string} text - Prose to link
 * @param {string} base - Issue URL prefix
 * @returns {string} The prose with issue links added
 */
const linkify = (text, base) => {
  const segments = base.replace(/\/+$/, '').split('/');
  const deep = base.split('/').length - 1 >= REPO_BASE_DEPTH;
  const repo = deep ? (segments.at(-2) ?? '') : '';

  return text.replaceAll(ISSUE_REFERENCE, (match, prefix, number) => {
    if (prefix && prefix.toLowerCase() !== repo.toLowerCase()) {
      return match;
    }

    return `#${number} ${base}${number}`;
  });
};

/**
 * Keeps an issue base only when it is an https URL.
 *
 * @param {string | null | undefined} base - Configured issue base
 * @returns {string | null} The base, or null when unusable
 */
const validBase = base =>
  typeof base === 'string' && base.startsWith('https://') ? base : null;

/**
 * Escapes the characters HTML (and Slack's control syntax) give meaning to.
 *
 * @param {string} text - Plain text
 * @returns {string} The text with `&`, `<` and `>` escaped
 */
const escapeHtml = text =>
  text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

/**
 * Styles a message for WhatsApp.
 *
 * @param {string} text - Markdown text
 * @param {string | null} [base] - Issue link base
 * @returns {string} The text in WhatsApp's markup
 */
export const style = (text, base = null) => {
  const styled = outsideCode(text, part =>
    optionList(
      starMarkup(part, (label, url) => `${label}: ${url}`),
      label => `*${label}*`
    )
  );
  const link = validBase(base);

  return link ? outsideCode(styled, part => linkify(part, link)) : styled;
};

/**
 * Renders Markdown prose as Telegram HTML.
 *
 * @param {string} part - Prose outside code
 * @param {string | null} base - Issue link base
 * @returns {string} The prose as Telegram HTML
 */
const telegramPart = (part, base) => {
  const linked = base ? linkify(part, base) : part;
  const html = escapeHtml(linked)
    .replaceAll(HEADING, '<b>$1</b>')
    .replaceAll(STAR_BULLET, '$1- ')
    .replaceAll(DOUBLE_STAR, '<b>$1</b>')
    .replaceAll(/(?<![*\w])\*([^*\n]+?)\*(?![*\w])/g, '<b>$1</b>')
    .replaceAll(DOUBLE_UNDERSCORE, '<i>$1</i>')
    .replaceAll(
      new RegExp(`(?<!${WORD})_([^_\\n]+?)_(?!${WORD})`, 'gu'),
      '<i>$1</i>'
    )
    .replaceAll(STRIKE, '<s>$1</s>')
    .replaceAll(
      LINK,
      (_match, label, url) =>
        `<a href="${url.replaceAll('"', '&quot;')}">${label}</a>`
    );

  return optionList(html, label => `<b>${label}</b>`);
};

/**
 * Renders a code span or fenced block as Telegram HTML.
 *
 * @param {string} code - The code part, backticks included
 * @returns {string} A `<pre>` or `<code>` element
 */
const telegramCode = code => {
  if (code.startsWith('```')) {
    const inner = code.slice(3, -3).replace(/^[\w+-]*\n/, '');

    return `<pre>${escapeHtml(inner)}</pre>`;
  }

  return `<code>${escapeHtml(code.slice(1, -1))}</code>`;
};

/**
 * Renders Markdown prose in Slack's mrkdwn.
 *
 * @param {string} part - Prose outside code
 * @param {string | null} base - Issue link base
 * @returns {string} The prose as mrkdwn
 */
const slackPart = (part, base) => {
  const linked = base ? linkify(part, base) : part;

  return optionList(
    starMarkup(escapeHtml(linked), (label, url) => `<${url}|${label}>`),
    label => `*${label}*`
  );
};

/**
 * Renders Markdown prose in Discord's Markdown dialect.
 *
 * @param {string} part - Prose outside code
 * @param {string | null} base - Issue link base
 * @returns {string} The prose for Discord
 */
const discordPart = (part, base) => {
  const linked = base ? linkify(part, base) : part;
  const marked = linked
    .replaceAll(DOUBLE_UNDERSCORE, '_$1_')
    .replaceAll(STAR_BULLET, '$1- ');

  return optionList(marked, label => `**${label}**`);
};

/**
 * Renders body text for one platform (no header or footer).
 *
 * @param {PlatformName} platform - Where the text goes
 * @param {string} text - Markdown text
 * @param {{ issueBase?: string | null }} [extra] - Issue link base
 * @returns {string} The text in the platform's markup
 */
export const renderText = (platform, text, extra = {}) => {
  const base = validBase(extra.issueBase);

  switch (platform) {
    case 'whatsapp':
      return style(text, base);
    case 'telegram':
      return outsideCode(text, part => telegramPart(part, base), telegramCode);
    case 'slack':
      return outsideCode(text, part => slackPart(part, base), escapeHtml);
    case 'discord':
      return outsideCode(text, part => discordPart(part, base));
    default:
      return base ? outsideCode(text, part => linkify(part, base)) : text;
  }
};

/**
 * Marks plain text bold in a platform's markup.
 *
 * @param {PlatformName} platform - Where the text goes
 * @param {string} text - Plain text
 * @returns {string} The bold text
 */
export const bold = (platform, text) => {
  switch (platform) {
    case 'telegram':
      return `<b>${escapeHtml(text)}</b>`;
    case 'discord':
    case 'web':
      return `**${text}**`;
    case 'slack':
      return `*${escapeHtml(text)}*`;
    default:
      return `*${text}*`;
  }
};

/**
 * Marks plain text italic in a platform's markup.
 *
 * @param {PlatformName} platform - Where the text goes
 * @param {string} text - Plain text
 * @returns {string} The italic text
 */
export const italic = (platform, text) => {
  switch (platform) {
    case 'telegram':
      return `<i>${escapeHtml(text)}</i>`;
    case 'slack':
      return `_${escapeHtml(text)}_`;
    default:
      return `_${text}_`;
  }
};
