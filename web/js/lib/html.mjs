import htm from 'htm';
import { h, render } from 'preact';

/** @import { Markup } from '../types.d.ts' */

// htm ships CommonJS-style typings, so under `nodenext` the default import
// types as the module namespace.
/** @type {{ bind: (factory: typeof h) => (strings: TemplateStringsArray, ...values: any[]) => any }} */
const htmFactory = /** @type {any} */ (htm);
const build = htmFactory.bind(h);

/** @type {WeakMap<TemplateStringsArray, string[]>} */
const normalized = new WeakMap();

/** @typedef {'edge' | 'open' | 'close' | 'text'} Side */

/**
 * What a whitespace run is preceded by: the edge of the static string (an
 * expression or the template's start), an opening tag, a closing or
 * self-closing tag, or text.
 *
 * @param {string} text - The static string
 * @param {number} index - Index of the character just before the run
 * @returns {Side} The kind of thing before the run
 */
const sideBefore = (text, index) => {
  const char = text[index];
  if (char === undefined) {
    return 'edge';
  }

  if (char !== '>') {
    return 'text';
  }

  if (text[index - 1] === '/') {
    return 'close';
  }

  const start = text.lastIndexOf('<', index);

  return start !== -1 && text[start + 1] === '/' ? 'close' : 'open';
};

/**
 * What a whitespace run is followed by: the edge of the static string, an
 * opening tag, a closing tag, or text.
 *
 * @param {string} text - The static string
 * @param {number} index - Index of the character just after the run
 * @returns {Side} The kind of thing after the run
 */
const sideAfter = (text, index) => {
  const char = text[index];
  if (char === undefined) {
    return 'edge';
  }

  if (char !== '<') {
    return 'text';
  }

  return text[index + 1] === '/' ? 'close' : 'open';
};

/**
 * htm drops every whitespace run that contains a line break where text meets a
 * tag or an expression, so a sentence wrapped by the formatter before `<code>`
 * or `${…}` loses its space. The formatter assumes HTML, where such a run is
 * one space: restore it where text flows on (text to text, an inline element or
 * an expression, and a closed element or an expression to text), and leave
 * indentation around block structure alone.
 *
 * @param {TemplateStringsArray} strings - Static parts of a tagged template
 * @returns {string[]} The parts with flowing line breaks turned into spaces,
 * cached per template
 */
const withHtmlWhitespace = strings => {
  const cached = normalized.get(strings);
  if (cached) {
    return cached;
  }

  const fixed = strings.map(part =>
    part.replaceAll(/\s*\n\s*/g, (run, offset, whole) => {
      const before = sideBefore(whole, offset - 1);
      const after = sideAfter(whole, offset + run.length);
      const flows =
        (before === 'text' && after !== 'close') ||
        ((before === 'close' || before === 'edge') && after === 'text');

      return flows ? ' ' : run;
    })
  );
  normalized.set(strings, fixed);

  return fixed;
};

/**
 * The tag every dashboard template uses: htm bound to Preact, with HTML's
 * whitespace rules for wrapped text.
 *
 * @param {TemplateStringsArray} strings - Static parts of the template
 * @param {...any} values - Interpolated values
 * @returns {any} Preact virtual nodes
 */
export const html = (strings, ...values) =>
  build(/** @type {any} */ (withHtmlWhitespace(strings)), ...values);

/**
 * Joins the class names that apply, so a component can add its variants and a
 * caller's extra classes without stray spaces.
 *
 * @param {...(string | false | null | undefined)} names - Class names; falsy
 * ones are skipped
 * @returns {string | undefined} The class attribute, or undefined for none
 */
export const classes = (...names) =>
  names.filter(Boolean).join(' ') || undefined;

/**
 * The words of some markup, as far as they are written in it: a component's
 * own output is not rendered here.
 *
 * @param {Markup} markup - Text, elements or lists of them
 * @returns {string} The text, trimmed and with single spaces
 */
export const wordsOf = markup => {
  /** @type {(node: any) => string} */
  const read = node => {
    if (Array.isArray(node)) {
      return node.map(read).join('');
    }
    if (typeof node === 'string' || typeof node === 'number') {
      return String(node);
    }
    return node && typeof node === 'object' ? read(node.props?.children) : '';
  };
  return read(markup).replaceAll(/\s+/g, ' ').trim();
};

export { render };
