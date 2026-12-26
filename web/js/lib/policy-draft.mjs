/** @typedef {Record<string, any>} Patch */
/** @typedef {{path:string, message:string}} Issue */

/**
 * Changes one leaf, pruning an empty parent so sibling defaults keep flowing.
 * @param {Patch} patch - Sparse project settings
 * @param {string} path - Relative setting name
 * @param {any} value - Undefined resets this setting
 * @returns {Patch} Updated overrides
 */
export function changeSetting(patch, path, value) {
  const [key, ...rest] = path.split('.');
  const next = { ...patch };
  let replacement = value;
  if (rest.length) {
    const child = changeSetting(patch[key] ?? {}, rest.join('.'), value);
    replacement = Object.keys(child).length ? child : undefined;
  }
  if (replacement === undefined) {
    delete next[key];
  } else {
    next[key] = replacement;
  }
  return next;
}

/**
 * Check the scalar constraints emitted by the two settings schemas.
 * @param {any} schema - Input schema
 * @param {any} value - Draft value
 * @returns {string | undefined} First problem with this leaf
 */
function scalarError(schema, value) {
  if (schema.type === 'integer') {
    if (!Number.isSafeInteger(value)) {
      return 'Enter a whole number.';
    }
    if (value < schema.minimum || value > schema.maximum) {
      return schema.maximum === Number.MAX_SAFE_INTEGER
        ? `Enter at least ${schema.minimum}.`
        : `Enter a value from ${schema.minimum} to ${schema.maximum}.`;
    }
    return;
  }
  if (typeof value !== schema.type) {
    return schema.type === 'string' ? 'Enter text.' : 'Use true or false.';
  }
  if (schema.enum && !schema.enum.includes(value)) {
    return `Choose ${schema.enum.join(', ')}.`;
  }
  if (value.length < schema.minLength) {
    return 'Enter a non-empty value.';
  }
  if (value.length > schema.maxLength) {
    return `Use at most ${schema.maxLength} characters.`;
  }
  if (schema.pattern && !new RegExp(schema.pattern).test(value)) {
    return 'Invalid format. Check the name or path.';
  }
}

/**
 * Validate only present overrides, including required members of list items.
 * @param {any} schema - Section from /settings/schema
 * @param {any} value - Parsed draft
 * @param {string} [path] - Location for error reporting
 * @returns {Issue[]} All schema problems
 */
export function policyIssues(schema, value, path = '') {
  /**
   * @param {string} message - Problem at this location
   * @returns {{ path: string; message: string }[]} A single validation issue with its field path and message.
   */
  const issue = message => [{ path, message }];
  if (schema.type === 'array') {
    if (!Array.isArray(value)) {
      return issue('Expected a list.');
    }
    if (value.length < schema.minItems) {
      return issue('Enter a command with balanced quotes.');
    }
    if (value.length > schema.maxItems) {
      return issue(`Use at most ${schema.maxItems} items.`);
    }
    return value.flatMap((item, index) =>
      policyIssues(schema.items, item, `${path}[${index}]`)
    );
  }
  if (schema.type !== 'object') {
    const message = scalarError(schema, value);
    return message ? issue(message) : [];
  }
  if (!value || Array.isArray(value) || typeof value !== 'object') {
    return issue('Expected an object.');
  }
  const keys = new Set([...Object.keys(value), ...(schema.required ?? [])]);
  return [...keys].flatMap(key => {
    const location = path ? `${path}.${key}` : key;
    if (!Object.hasOwn(schema.properties, key)) {
      return [{ path: location, message: 'Unknown setting.' }];
    }
    if (!Object.hasOwn(value, key)) {
      return [{ path: location, message: 'Required.' }];
    }
    return policyIssues(schema.properties[key], value[key], location);
  });
}

const installs =
  /(?:^|\s)(?:npm (?:ci|clean-install|i|install)|pnpm (?:i|install)|yarn(?: install)?|bun (?:i|install))(?:\s+-|\s*$|\s*[;&|])/;

/**
 * A check job starts from a fresh checkout, where only the project's setup
 * command runs before the checks.
 * @param {{installCommand?:string[]|null,setupCommand?:string|null}|undefined} project - Saved project
 * @param {string[][]} checks - Commands in effect
 * @returns {string[]|undefined} The install step to offer
 */
export const missingInstall = (project, checks) =>
  project?.installCommand &&
  !project.setupCommand &&
  checks.length &&
  !checks.some(args => installs.test(args.join(' ')))
    ? project.installCommand
    : undefined;

/**
 * Quote argv so even literal quotes, backslashes and line breaks round trip.
 * @param {string[]} args - Program and arguments
 * @returns {string} Editable command
 */
export const commandText = args =>
  args
    .map(arg => (!arg || /[\s"'\\]/.test(arg) ? JSON.stringify(arg) : arg))
    .join(' ');

/**
 * Read literal arguments without shell expansion. An unfinished quote leaves
 * an invalid empty command until the editor is complete.
 * @param {string} text - Input line
 * @returns {string[]} Argument vector
 */
export function commandArgs(text) {
  const args = [];
  let word = '';
  let started = false;
  const tokens = /\s+|"(?:[^"\\]|\\.)*"|'[^']*'|[^\s"']+|["']/g;
  for (const [part] of text.matchAll(tokens)) {
    if (/^\s/.test(part)) {
      if (started) {
        args.push(word);
      }
      started = false;
      word = '';
    } else if (part === '"' || part === "'") {
      return [];
    } else {
      started = true;
      try {
        const literal = part.startsWith("'") ? part.slice(1, -1) : part;
        word += part.startsWith('"') ? JSON.parse(part) : literal;
      } catch {
        return [];
      }
    }
  }
  return started ? [...args, word] : args;
}
