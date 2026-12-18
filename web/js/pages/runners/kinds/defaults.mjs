/**
 * The option values a form starts from: a pool's own, else the kind's
 * defaults, for each option the form has a field for.
 *
 * @param {any} pool - The pool, or null for a new one
 * @param {Record<string, unknown>} defaults - The options and their defaults
 * @returns {Record<string, any>} The options
 */
export const optionsOf = (pool, defaults) =>
  Object.fromEntries(
    Object.entries(defaults).map(([key, fallback]) => [
      key,
      pool?.options?.[key] ?? fallback,
    ])
  );

/**
 * No secret to send: the kind takes none, or takes it from the CLI.
 *
 * @returns {undefined} Nothing
 */
export const noSecret = () => undefined;

/**
 * No credential inputs.
 *
 * @returns {Record<string, string>} None
 */
export const noCredential = () => ({});

/**
 * The name of an option in an error, from its path under `options`.
 *
 * @param {string} path - The path, such as `labels.3`
 * @returns {string} The name
 */
const pathName = path => path;

/**
 * What the server refused about the options that no field shows, such as
 * one entry of a list or an option the form has no field for, joined into
 * one message: each named by its path under `options` (`labels.3: …`), or
 * by `name`.
 *
 * @param {Record<string, string>} errors - The form's errors by field
 * @param {{ shown?: string[], name?: (path: string) => string }} [how] - The
 * options a field shows, and how to name one
 * @returns {string | undefined} The message, or undefined when none
 */
export const otherOptionErrors = (
  errors,
  { shown = [], name = pathName } = {}
) => {
  const lines = Object.entries(errors)
    .filter(([key]) => key === 'options' || key.startsWith('options.'))
    .map(([key, message]) => [key.slice('options.'.length), message])
    .filter(([path]) => !shown.includes(path))
    .map(([path, message]) => (path ? `${name(path)}: ${message}` : message));

  return lines.length > 0 ? lines.join('; ') : undefined;
};
