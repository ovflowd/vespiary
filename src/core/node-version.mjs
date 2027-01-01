// `bin/vespiary.mjs` loads this before anything else, also on a Node.js that is
// too old for the rest, so it imports nothing and keeps to old syntax.

/** The oldest Node.js release (major, minor) Vespiary runs on. */
export const MIN_NODE_VERSION = Object.freeze([26, 13]);

/**
 * Whether a Node.js version is recent enough for Vespiary.
 *
 * @param {string} version - A version such as `26.13.0`
 * @returns {boolean} True when it is at least the minimum
 */
export const nodeVersionOk = version => {
  const [major = 0, minor = 0] = version.split('.').map(Number);
  const [minMajor = 0, minMinor = 0] = MIN_NODE_VERSION;

  return major > minMajor || (major === minMajor && minor >= minMinor);
};

/**
 * Commands that a unit, the daemon, an installer or the updater starts, with
 * the Node.js of the service. What else comes in was typed, or started by a
 * program such as an MCP client, with the first `node` on its PATH.
 */
const SERVICE_COMMANDS = new Set([
  'daemon',
  'exec-wrapper',
  'gate',
  'git-sign',
  'init',
  'install service',
  'sign',
  'signer serve',
  'status-line',
]);

/**
 * What to do about a Node.js that is too old. An updater that replaced the
 * package shows this as the reason it put the old one back, cut to 500
 * characters with the command before it.
 *
 * @param {string} version - Its version
 * @param {string[]} argv - `process.argv`: its binary, Vespiary and what runs
 * @returns {string | null} The advice, or null when the version is fine
 */
export const oldNodeProblem = (version, [node, entry, command, action]) => {
  if (nodeVersionOk(version)) {
    return null;
  }

  const minimum = MIN_NODE_VERSION.join('.');

  if (
    SERVICE_COMMANDS.has(command) ||
    SERVICE_COMMANDS.has(`${command} ${action}`)
  ) {
    return `needs Node.js ${minimum} or later, but ${node} is ${version}. Install Node.js ${MIN_NODE_VERSION[0]} (https://nodejs.org/en/download). If you have it, repeat \`vespiary install service\` and \`sudo vespiary install system-updates\` with their options.`;
  }

  return `needs Node.js ${minimum} or later, but this folder or shell uses ${version} (${node}). Put the full path of a newer one in front: /path/to/node ${entry}`;
};
