import lists from '#providers/model-lists.json' with { type: 'json' };

/** Local tags and arbitrary routes have no verified runtime digest, and Grok
 * reports no model. Only compare releases whose provider and canonical name we
 * recognize and whose agent reports them.
 * @param {string} target - Provider and optional model
 * @returns {string|undefined} Release, family alias or provider default */
export function identity(target) {
  const [provider, ...parts] = target.split(':');
  const name = parts
    .join(':')
    .toLowerCase()
    .replace(/\[1m\]$/, '')
    .replace(/-\d{4}-?\d{2}-?\d{2}$/, '');
  if (provider === 'claude') {
    const id = name.replace(/^claude-/, '').replace('.', '-');
    if (
      !parts.length ||
      ['sonnet', 'opus', 'haiku', 'fable'].includes(id) ||
      lists.claude.includes(`claude-${id}`)
    ) {
      return `claude:${id}`;
    }
  }
  if (provider === 'codex' && (!parts.length || lists.openai.includes(name))) {
    return `codex:${name}`;
  }
}

/** @param {string} selected - Node selection
 * @param {string} [reported] - Model from usage
 * @returns {string|undefined} A release consistent with the selection */
export function execution(selected, reported) {
  const choice = identity(selected);
  const actual = reported && identity(`${selected.split(':')[0]}:${reported}`);
  if (!choice || !actual || !/\d/.test(actual)) {
    return;
  }
  return covers(choice, actual) ? actual : undefined;
}

/** @param {string} choice - Canonical selection
 * @param {string} other - Canonical selection or release
 * @returns {boolean} Whether a default, family or exact name includes it */
export function covers(choice, other) {
  return (
    choice === other ||
    (choice.endsWith(':') && other.startsWith(choice)) ||
    (/^claude:[a-z]+$/.test(choice) && other.startsWith(`${choice}-`))
  );
}

/** @param {string} a - Canonical selection or release
 * @param {string} b - Canonical selection or release
 * @returns {boolean} Whether no default, family or exact name joins them */
export const distinct = (a, b) => !covers(a, b) && !covers(b, a);

/** @param {string} selected - Node selection
 * @param {unknown} names - Every model that the usage names
 * @returns {(string|undefined)[]} Their releases, undefined where unknown */
export const releases = (selected, names) => {
  const [provider] = selected.split(':');
  return (Array.isArray(names) ? names : []).map(name =>
    execution(String(provider), String(name))
  );
};
