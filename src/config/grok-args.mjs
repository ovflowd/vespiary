const switches = new Set([
  '--always-approve',
  '--yolo',
  '--dangerously-skip-permissions',
]);
const options = new Set([
  '--permission-mode',
  '--allow',
  '--allowedTools',
  '--allowed-tools',
  '--deny',
  '--disallowedTools',
  '--disallowed-tools',
  '--tools',
  '--sandbox',
  '--add-dir',
]);

/**
 * Keep Grok Build's permission controls owned by the adapter. A missing
 * operand must never swallow the next option during an upgrade.
 * @param {string[]} args - Saved CLI arguments
 * @returns {string[]} Arguments unrelated to permissions
 */
export function grokExtraArgs(args) {
  let skipValue = false;
  return args.filter(arg => {
    if (typeof arg !== 'string') {
      skipValue = false;
      return true;
    }
    const operand = skipValue && !arg.startsWith('-');
    const [flag] = arg.split('=', 1);
    skipValue = options.has(flag) && flag === arg;
    return (
      !operand &&
      !options.has(flag) &&
      !switches.has(flag) &&
      arg !== 'bypassPermissions'
    );
  });
}
