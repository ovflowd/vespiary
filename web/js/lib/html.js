import htm from "htm";
import { h, render } from "preact";

// htm ships CommonJS-style typings, so under `nodenext` the default import types as the module namespace.
/** @type {{ bind: (factory: typeof h) => (strings: TemplateStringsArray, ...values: any[]) => any }} */
const htmFactory = /** @type {any} */ (htm);
const build = htmFactory.bind(h);

/** @type {WeakMap<TemplateStringsArray, string[]>} */
const normalized = new WeakMap();

/**
 * What a whitespace run borders on one side: the edge of the static string (an expression or the template's end),
 * an opening tag, a closing or self-closing tag, or text.
 * @param {string} text
 * @param {number} index  the character next to the run, on that side
 * @param {boolean} before
 * @returns {'edge' | 'open' | 'close' | 'text'}
 */
function sideOf(text, index, before) {
  const char = text[index];
  if (char === undefined) return "edge";
  if (before) {
    if (char !== ">") return "text";
    if (text[index - 1] === "/") return "close";
    const start = text.lastIndexOf("<", index);
    return start !== -1 && text[start + 1] === "/" ? "close" : "open";
  }
  if (char !== "<") return "text";
  return text[index + 1] === "/" ? "close" : "open";
}

/**
 * htm drops every whitespace run that contains a line break where text meets a tag or an expression, so a sentence
 * wrapped by the formatter before `<code>` or `${…}` loses its space. The formatter assumes HTML, where such a run
 * is one space: restore it where text flows on (text to text, an inline element or an expression, and a closed
 * element or an expression to text), and leave indentation around block structure alone.
 * @param {TemplateStringsArray} strings
 */
function withHtmlWhitespace(strings) {
  let fixed = normalized.get(strings);
  if (!fixed) {
    fixed = strings.map((part) =>
      part.replace(/\s*\n\s*/g, (run, offset, whole) => {
        const before = sideOf(whole, offset - 1, true);
        const after = sideOf(whole, offset + run.length, false);
        const flows =
          (before === "text" && after !== "close") || ((before === "close" || before === "edge") && after === "text");
        return flows ? " " : run;
      }),
    );
    normalized.set(strings, fixed);
  }
  return fixed;
}

/**
 * @param {TemplateStringsArray} strings
 * @param {...any} values
 * @returns {any}
 */
export function html(strings, ...values) {
  return build(/** @type {any} */ (withHtmlWhitespace(strings)), ...values);
}

export { render };
