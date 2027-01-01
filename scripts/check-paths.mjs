/** What the text of a module says about files that no import shows. */

/** Comments and web addresses name files without reading them. */
export const MENTIONS =
  /^[ \t]*(\/\/|\/\*\*|\*).*$|\/\*\*(?:(?!\/\*\*).)*?\*\/|https?:\/\/[^\s'"`]+/gm;

/** Imports nothing. */
const DATA = /\.(?:json|css|html|md|svg|txt)$/;
export const TEST = /\.(?:test|stories)\.mjs$/;

/**
 * @param {string} specifier - Bare import
 * @returns {string} Name of the package, without the path inside it
 */
const packageOf = specifier =>
  specifier
    .split('/')
    .slice(0, specifier.startsWith('@') ? 2 : 1)
    .join('/');

/**
 * @param {string} text - Text to match as it is
 * @returns {string} Text escaped for use inside a regular expression.
 */
export const literal = text => text.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Whether an import leaves the project. Its own packages do not, although
 * they are imported by name.
 * @param {string} specifier - Import
 * @param {Set<string>} packages - The project's own
 * @returns {boolean} True for built-in and installed packages */
export const installed = (specifier, packages) =>
  !/^(?:[./#]|file:|data:)/.test(specifier) &&
  !packages.has(packageOf(specifier));

/** Paths a module passes to a worker, a child process, `require` or a mock. */
const LOADS =
  /(?:\b(require)(?:\.resolve)?|\b(import\.meta\.resolve|mock\.module)|\bnew URL)\(\s*(['"`])([\w.#@].*?)\3/g;

/**
 * @param {string} text - Module without comments
 * @param {Set<string>} packages - The project's own
 * @returns {string[]} Specifiers of code that no import statement shows
 */
export const loads = (text, packages) =>
  [...text.matchAll(LOADS)]
    .filter(([, required, asked, , name]) => {
      if (/^[\w@]/.test(name)) {
        return Boolean(required ?? asked) && packages.has(packageOf(name));
      }
      return required || name.startsWith('#')
        ? !DATA.test(name)
        : /\.[cm]?js$/.test(name.split('?')[0]);
    })
    .map(([, , , , name]) => name);
