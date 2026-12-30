/**
 * The tools that write the file they name, shared with the gate, which asks
 * before some of them run.
 */
export const EDIT_TOOLS = new Set([
  'Edit',
  'Write',
  'MultiEdit',
  'NotebookEdit',
]);

/**
 * Whether a request is the gate's question about a tool that edits a file.
 *
 * @param {{ kind: string, detail?: Record<string, unknown> }} approval - The request
 * @returns {boolean} True when it is
 */
export const isGateEdit = ({ kind, detail }) =>
  ['gate', 'gate.owner'].includes(kind) && EDIT_TOOLS.has(String(detail?.tool));

/**
 * @param {unknown} change - What a file edit changes, as an approval stores it
 * @returns {string[]} All its texts
 */
const textsOf = change =>
  Array.isArray(change)
    ? change.flatMap(piece =>
        Object.values(piece ?? {}).filter(value => typeof value === 'string')
      )
    : [];

/**
 * Whether an edit removes or writes Windows line endings, which look like any
 * other line break.
 *
 * @param {unknown} change - What it changes
 * @returns {boolean} True when it does
 */
export const hasWindowsLines = change =>
  textsOf(change).some(text => text.includes('\r'));

/**
 * An edit with its line endings where a person can see them. If all of them are
 * Windows ones, saying so once is enough. Else each of those is marked, since
 * they can be all that the edit changes.
 *
 * @param {any[]} change - What it changes
 * @returns {{ change: any[], note: string }} It for the page, and what to say
 */
export const shownLineEndings = change => {
  if (!hasWindowsLines(change)) {
    return { change, note: '' };
  }

  const isMixed = textsOf(change).some(text => /(?<!\r)\n/.test(text));
  const mark = isMixed ? '\ufffd' : '';

  return {
    change: change.map(piece =>
      Object.fromEntries(
        Object.entries(piece).map(([key, value]) => [
          key,
          typeof value === 'string' ? value.replaceAll('\r', mark) : value,
        ])
      )
    ),
    note: isMixed
      ? 'Some line breaks in this edit are Windows line endings, marked with \ufffd.'
      : 'Every line break in this edit is a Windows line ending.',
  };
};
