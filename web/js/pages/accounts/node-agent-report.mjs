import { canRun } from '../../lib/provider-hosts.mjs';

/** The agent CLIs a node reports, in the order they are listed. */
const AGENT_CLIS = ['claude', 'codex', 'opencode', 'grok', 'copilot'];

/** Those whose account can be signed in on another node from here. */
const SIGNS_IN = new Set(['claude', 'codex', 'grok', 'copilot']);

/** Compares names as people read them: numbers by value. */
const NATURAL = new Intl.Collator('en', { numeric: true });

/**
 * Whether a node's account report has a provider signed in: all that is known
 * of a node that does not report its CLIs.
 *
 * @param {any} node - A /cluster/status entry
 * @param {any[]} accounts - Every account
 * @param {string} id - The provider
 * @returns {true | undefined} True when one of its accounts is signed in there
 */
const signedInByAccount = (node, accounts, id) => {
  const logins = Array.isArray(node.stats?.logins) ? node.stats.logins : [];
  const found = logins.some(
    (/** @type {any} */ login) =>
      login?.signedIn === true &&
      accounts.some(item => item.id === login.id && item.provider === id)
  );

  return found || undefined;
};

/**
 * What a node says of one CLI. Nobody checked the report's shape and it is
 * another machine's word, so only booleans and the version are taken from it.
 *
 * @param {any} node - A /cluster/status entry
 * @param {string} id - A provider the dashboard knows
 * @returns {{ id: string, enabled: boolean, detected: { installed: boolean, version?: string, authenticated?: boolean }, login: { needed: boolean } } | null}
 * The CLI, or null when the node says nothing of it
 */
export const nodeAgent = (node, id) => {
  const list = Array.isArray(node.stats?.agents) ? node.stats.agents : [];
  const entry = list.find((/** @type {any} */ item) => item?.id === id);
  if (!entry) {
    return null;
  }

  const installed = entry.detected?.installed === true;
  const version = entry.detected?.version;
  // Without the CLI there is no login to speak of.
  const authenticated = installed ? entry.detected?.authenticated : undefined;

  return {
    id,
    enabled: entry.enabled !== false,
    detected: {
      installed,
      version:
        typeof version === 'string' && version
          ? version.slice(0, 40)
          : undefined,
      authenticated:
        typeof authenticated === 'boolean' ? authenticated : undefined,
    },
    login: { needed: entry.login?.needed !== false },
  };
};

/**
 * @typedef {object} AgentRow
 * @property {string} id - The provider
 * @property {ReturnType<typeof nodeAgent>} reported - What the node says
 * @property {any} login - What the login badge shows
 * @property {boolean | undefined} signedIn - Whether it is signed in there
 * @property {boolean} signsIn - Whether it can be signed in from here
 */

/**
 * The rows of one node's table.
 *
 * @param {any} node - A /cluster/status entry
 * @param {{ accounts: any[], done: string[], blocked: boolean }} known - Every
 * account, the sign-ins that just worked, and whether the node is out of reach
 * @returns {AgentRow[]} A row for each CLI that can run on the node
 */
export const agentRows = (node, { accounts, done, blocked }) =>
  AGENT_CLIS.filter(id => canRun(node, id)).map(id => {
    const reported = nodeAgent(node, id);
    const signedIn = done.includes(`${node.id}:${id}`)
      ? true
      : (reported?.detected.authenticated ??
        (reported ? undefined : signedInByAccount(node, accounts, id)));

    return {
      id,
      reported,
      signedIn,
      login: {
        enabled: reported?.enabled ?? true,
        detected: { authenticated: signedIn },
        login: reported?.login,
      },
      signsIn:
        !blocked && SIGNS_IN.has(id) && reported?.detected.installed !== false,
    };
  });

/**
 * @param {AgentRow[]} clis - The installed and enabled CLIs
 * @returns {string} What to say when none waits for a sign-in
 */
const calmText = clis => {
  // OpenCode never says whether it is signed in: its silence is no news.
  const told = clis.filter(
    row => row.signedIn !== undefined || SIGNS_IN.has(row.id)
  );
  if (told.length === 0) {
    return 'No CLIs to sign in';
  }

  const unknown = told.filter(row => row.signedIn === undefined).length;
  if (unknown > 0) {
    return `${unknown} ${unknown === 1 ? 'sign-in' : 'sign-ins'} unknown`;
  }

  return told.every(row => row.signedIn)
    ? 'All signed in'
    : 'No sign-in needed';
};

/**
 * @typedef {object} NodeSummary
 * @property {boolean} offline - Whether it is down
 * @property {boolean} reported - Whether it has reported its CLIs
 * @property {number} needed - How many CLIs wait for a sign-in
 * @property {string} text - The sign-ins in words, empty when one is needed
 * or nothing was reported
 */

/**
 * What a node's closed row says.
 *
 * @param {any} node - A /cluster/status entry
 * @param {AgentRow[]} rows - Its CLIs
 * @returns {NodeSummary} The state
 */
export const nodeSummary = (node, rows) => {
  const reported = rows.some(row => row.reported);
  const clis = rows.filter(
    row => row.reported?.enabled && row.reported.detected.installed
  );
  const needed = clis.filter(
    row => row.signedIn === false && row.reported?.login.needed
  ).length;
  const tunnelDown =
    node.tunnel?.connected === false && Boolean(node.tunnel.version);

  return {
    offline: tunnelDown || node.health === 'stale',
    reported,
    needed,
    text: reported && needed === 0 ? calmText(clis) : '',
  };
};

/**
 * @param {NodeSummary} summary - A node's state
 * @returns {number} Its place in the list: the lower, the sooner
 */
const rank = ({ offline, reported, needed }) => {
  if (needed > 0 && !offline) {
    return 0;
  }

  if (offline) {
    return 1;
  }

  return reported ? 3 : 2;
};

/**
 * Puts what needs attention first: a sign-in to do, then offline, then not
 * reported, each by name.
 *
 * @param {{ node: any, summary: NodeSummary }} left - One node
 * @param {{ node: any, summary: NodeSummary }} right - Another
 * @returns {number} Which comes first
 */
export const byAttention = (left, right) =>
  rank(left.summary) - rank(right.summary) ||
  NATURAL.compare(left.node.name, right.node.name);

/**
 * The other nodes that run agents. Only the leader lists them: any other node
 * shows its own alone.
 *
 * @param {any} cluster - GET /cluster/status, once loaded
 * @returns {{ satellites: any[], members: any[] }} The nodes with a row, and
 * those with a dashboard of their own
 */
export const otherNodes = cluster => {
  const nodes = cluster?.nodes ?? [];
  const self = nodes.find(
    (/** @type {any} */ node) => node.id === cluster.nodeId
  );
  const others = self?.leader
    ? nodes.filter(
        (/** @type {any} */ node) =>
          node !== self && AGENT_CLIS.some(id => canRun(node, id))
      )
    : [];

  return {
    // A Mac runs local models only, which need no login.
    satellites: others.filter(
      (/** @type {any} */ node) =>
        node.role === 'satellite' && node.platform !== 'darwin'
    ),
    members: others.filter(
      (/** @type {any} */ node) => node.role !== 'satellite'
    ),
  };
};
