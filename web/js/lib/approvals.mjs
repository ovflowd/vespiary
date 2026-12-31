import { textOfMarkdown } from '../components/markdown/parse.mjs';
import { actorOf, actorText } from './actors.mjs';
import { SYSTEM_APPROVAL_KINDS } from './constants.mjs';
import { isGateEdit } from './file-edits.mjs';
import { plural, platformLabel, sentenceCase } from './format.mjs';

/** @import { NoticeTone } from '../types.d.ts' */

/**
 * @typedef {object} ApprovalContext
 * @property {any} [write] - The write back a `source.write` approval covers,
 * when it was found
 * @property {string | null} [nodeName] - The name of the node it concerns
 */

/**
 * @typedef {object} ApprovalEffect
 * @property {string} text - What approving does, in a sentence
 * @property {NoticeTone} tone - How much it can break: `danger` when it deletes or
 * cancels, `warn` when it changes something, `info` when Vespiary cannot tell
 */

/** What the dashboard calls each kind Vespiary files. */
const KIND_LABELS = /** @type {Record<string, string>} */ ({
  approval: 'Review loop decision',
  'review-cap': 'Extend review rounds',
  'orchestrator.decision': 'Decision',
  'mcp-server': 'Allow MCP access',
  'unsigned-skill': 'Allow an unsigned skill',
  land: 'Land a change',
  'source.write': 'Write back files',
  'queue.clear': 'Clear the queue',
  'runner.job': 'Run a job for a runner session',
  'node.files.fetch': 'Fetch a file from a node',
  'node.files.put': 'Drop a file on a node',
  'mcp.confirm': 'Confirm an MCP tool call',
  'issue.write': 'Approve a forge issue change',
  'updates.system': 'Upgrade system packages',
});

/** How each decision reads after "by". */
export const DECISIONS = /** @type {Record<string, string>} */ ({
  approved: 'Approved',
  denied: 'Denied',
  cancelled: 'Withdrawn',
});

/**
 * What each answer to a review loop decision is called, by its stored key.
 *
 * @type {ReadonlyMap<string, string>}
 */
export const REVIEW_CHOICES = new Map([
  ['another', 'Another round'],
  ['three', 'Three more rounds'],
  ['sweep', 'Class sweep'],
  ['land', 'Accept findings and file follow-ups'],
  ['cancel', 'Cancel loop'],
]);

/** Where a decision came from, for the `via` values that are no platform. */
const VIAS = /** @type {Record<string, string>} */ ({
  web: 'the dashboard',
  socket: 'the CLI',
  token: 'the API',
  mcp: 'MCP',
  'standing-rule': 'a standing approval',
});

/**
 * Kinds whose summary is Vespiary's sentence around names the requester
 * chose: a job title, a file name or path, a tool call's arguments.
 */
const QUOTING_KINDS = new Set([
  'runner.job',
  'node.files.fetch',
  'node.files.put',
  'mcp.confirm',
  'issue.write',
]);

/**
 * The name of an approval's kind: Vespiary's own kinds in words, any other
 * exactly as the requester named it. A requester's kind is never put into
 * words, so `write_back_files` cannot pass for Vespiary's `source.write`.
 *
 * @param {string} kind - e.g. `source.write` or `deploy`
 * @returns {string} e.g. `Write back files` or `deploy`
 */
export const kindLabel = kind => KIND_LABELS[kind] ?? kind;

/**
 * Vespiary's kinds whose name in words contains `text`, ignoring case, so a
 * search of the history finds what its table shows.
 *
 * @param {string} text - The search text
 * @returns {string[]} The kinds
 */
export const kindsLabelled = text => {
  const needle = text.trim().toLowerCase();

  return needle
    ? Object.keys(KIND_LABELS).filter(kind =>
        KIND_LABELS[kind]?.toLowerCase().includes(needle)
      )
    : [];
};

/**
 * The kinds a search of the history finds beside those that contain its text:
 * Vespiary's by their words, a requester's by the ways to join them.
 *
 * @param {string} text - The search text
 * @returns {string[]} The kinds
 */
export const kindsReading = text => {
  const words = text.trim().toLowerCase().split(/\s+/);
  return [
    ...kindsLabelled(text),
    ...(words.length > 1
      ? ['.', '_', '-'].map(joint => words.join(joint))
      : []),
  ];
};

/**
 * Whether Vespiary wrote an approval's summary: a kind only it files. Any
 * other summary is the requester's own words, which Vespiary does not check.
 *
 * @param {string} kind - The approval's kind
 * @returns {boolean} True for Vespiary's own wording
 */
export const vespiaryWorded = kind => SYSTEM_APPROVAL_KINDS.includes(kind);

/**
 * Who wrote an approval's summary, as the card labels it: Vespiary alone,
 * Vespiary quoting names the requester chose, or the requester.
 *
 * @param {string} kind - The approval's kind
 * @returns {string} The label
 */
export const summaryVoice = kind => {
  if (!vespiaryWorded(kind)) {
    return 'In the requester’s words';
  }

  return QUOTING_KINDS.has(kind)
    ? 'Vespiary’s description, quoting the requester'
    : 'Vespiary’s description';
};

/**
 * Where a decision was taken: the dashboard, the CLI, MCP, the API, or the
 * chat platform of `<platform>:<channel>`.
 *
 * @param {string | null | undefined} via - The approval's `decidedVia`
 * @returns {string | null} e.g. `Telegram`, or null when unknown
 */
export const viaLabel = via => {
  if (!via) {
    return null;
  }

  const platform = via.includes(':') ? via.slice(0, via.indexOf(':')) : null;

  return VIAS[via] ?? (platform ? platformLabel(platform) : via);
};

/**
 * Where a decision was taken, unless that only repeats who took it: the CLI
 * decides over the CLI's socket.
 *
 * @param {{ decidedBy: string | null, decidedVia: string | null }}
 * approval - The approval
 * @returns {string | null} e.g. `Telegram`, or null
 */
export const decidedWhere = approval => {
  const via = viaLabel(approval.decidedVia);

  return via === actorOf(approval.decidedBy).name ? null : via;
};

/**
 * How an approval's state reads: a cancelled one was dismissed or withdrawn.
 *
 * @param {string} state - The state
 * @param {boolean} [dismissed] - Whether a person dismissed it
 * @returns {string} e.g. `approved`, `dismissed` or `withdrawn`
 */
export const stateLabel = (state, dismissed) => {
  if (state !== 'cancelled') {
    return state;
  }
  return dismissed ? 'dismissed' : 'withdrawn';
};

/** @param {{state:string,dismissed?:boolean}} approval - Recorded decision
 * @returns {string} The decision as a timestamp label */
export const approvalOutcome = ({ state, dismissed }) =>
  sentenceCase(stateLabel(state, dismissed));

/**
 * How a decided approval ended, by whom and where.
 *
 * @param {{ state: string, decidedBy: string | null, decidedVia: string | null }}
 * approval - The approval
 * @returns {string} e.g. `Approved by Robin via Discord`, `Expired: nobody
 * decided in time`
 */
export const decisionText = approval => {
  const verb = DECISIONS[approval.state];
  if (!verb) {
    return approval.state === 'expired'
      ? 'Expired: nobody decided in time'
      : approval.state;
  }

  const via = decidedWhere(approval);

  return `${verb} by ${actorText(approval.decidedBy)}${via ? ` via ${via}` : ''}`;
};

/**
 * The first line of a summary as plain text, for one-line lists and
 * tooltips.
 *
 * @param {string} summary - The approval's Markdown summary
 * @returns {string} Its first non-empty line, without Markdown
 */
export const headline = summary => {
  const line = summary.split('\n').find(text => text.trim() !== '') ?? '';

  return textOfMarkdown(line);
};

/** The most of a summary a closed row quotes, in characters. */
const EXCERPT_MAX = 160;

/**
 * The start of a whole summary as plain text, later paragraphs included. It
 * ends in an ellipsis whenever it leaves out any of the text.
 *
 * @param {string} summary - The approval's Markdown summary
 * @returns {string} At most {@link EXCERPT_MAX} characters and an ellipsis
 */
export const excerpt = summary => {
  const text = textOfMarkdown(summary);
  if (text.length <= EXCERPT_MAX) {
    return text;
  }
  const start = text.slice(0, EXCERPT_MAX + 1);
  const space = start.lastIndexOf(' ');
  // A long word, such as a URL, is cut where the space runs out.
  const end = space > EXCERPT_MAX / 2 ? space : EXCERPT_MAX;

  // Never half an emoji.
  return `${start
    .slice(0, end)
    .replace(/[\uD800-\uDBFF]$/, '')
    .trimEnd()}…`;
};

/**
 * What approving a write back does: the files it writes and deletes, counted
 * from the write when it was found.
 *
 * @param {Record<string, any>} detail - The approval's detail
 * @param {any} write - The write back, or nothing
 * @returns {ApprovalEffect} The effect
 */
const writeEffect = (detail, write) => {
  const where = detail.remote ?? 'its file remote';
  if (!write) {
    return {
      text: `Vespiary changes ${plural(Number(detail.files ?? 0), 'file')} on ${where}.`,
      tone: 'warn',
    };
  }

  /** @type {{ action: string }[]} */
  const changes = write.changes;
  const deletes = changes.filter(change => change.action === 'delete').length;
  const writes = plural(changes.length - deletes, 'file');

  return deletes > 0
    ? {
        text: `Vespiary writes ${writes} to ${where} and deletes ${plural(deletes, 'file')} there.`,
        tone: 'danger',
      }
    : { text: `Vespiary writes ${writes} to ${where}.`, tone: 'warn' };
};

/**
 * What approving clears of the queue: every job the filter matches when the
 * clear runs, which may be more or fewer than when it was asked.
 *
 * @param {Record<string, any>} detail - The clear's filter and count
 * @returns {ApprovalEffect} The effect
 */
const clearEffect = detail => {
  const state = detail.state ?? 'queued';
  const scope = detail.project ? ` of ${detail.project}` : ' of every project';
  const asked =
    typeof detail.count === 'number' ? ` (${detail.count} when asked)` : '';

  return {
    text: `Vespiary cancels every ${state} job${scope}${asked}.`,
    tone: 'danger',
  };
};

/**
 * The package names of a system upgrade's detail.
 *
 * @param {unknown} packages - The detail's packages
 * @returns {string} e.g. `git and tmux`
 */
const packageNames = packages => {
  const names = Array.isArray(packages)
    ? packages.map(entry => String(entry?.name ?? entry))
    : [];

  if (names.length === 0) {
    return 'its packages';
  }

  return names.length === 1
    ? (names[0] ?? '')
    : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
};

/**
 * What to judge a request by that Vespiary cannot check: a summary can cut
 * the command it is about and names no change of a file edit, and a list leaves
 * a long one out of the detail.
 *
 * @param {{ kind: string, detail?: Record<string, any>, omitted?: string[] }}
 * approval - The approval
 * @returns {string} What to do before deciding
 */
const whatToRead = approval => {
  const { detail, omitted } = approval;

  if (isGateEdit(approval)) {
    return 'read the whole change in its details';
  }

  return typeof detail?.command === 'string' || omitted?.includes('command')
    ? 'read the whole command in its details'
    : 'judge it by the summary';
};

/**
 * What approving an approval does, as far as Vespiary knows: for its own
 * kinds, what it then does itself; for any other, that the requester is told
 * yes and acts on its own.
 *
 * @param {{ kind: string, requestedBy: string, detail: Record<string, any>,
 * omitted?: string[] }} approval - The approval
 * @param {ApprovalContext} [context] - The write back and the node, when found
 * @returns {ApprovalEffect} The effect
 */
export const approvalEffect = (approval, context = {}) => {
  const detail = approval.detail ?? {};
  const node = context.nodeName ?? 'the node';
  switch (approval.kind) {
    case 'approval':
      return {
        tone: 'warn',
        text: 'The selected action applies to this commit. Only an owner can decide.',
      };
    case 'source.write':
      return writeEffect(detail, context.write);
    case 'queue.clear':
      return clearEffect(detail);
    case 'runner.job':
      return {
        text: 'The parked job is queued to run. If the approval is denied, withdrawn or expires, the job is cancelled.',
        tone: 'warn',
      };
    case 'node.files.fetch':
      return {
        text: `Vespiary copies ${detail.root}:${detail.path} from ${node} to the primary.`,
        tone: 'warn',
      };
    case 'node.files.put':
      return {
        text: `Vespiary drops ${detail.name} into ${node}:${detail.root} as a new file.`,
        tone: 'warn',
      };
    case 'updates.system':
      return {
        text: `Vespiary drains ${node}, and once no job runs there its root helper upgrades ${packageNames(detail.packages)} with apt.`,
        tone: 'warn',
      };
    case 'unsigned-skill':
      return {
        text: `Agents can follow instructions from ${detail.name} ${detail.version} in enabled projects. No trusted publisher vouches for this pin. Checksum ${detail.checksum}.`,
        tone: 'danger',
      };
    case 'mcp-server':
      return {
        text: mcpEffect(detail),
        tone: 'danger',
      };
    case 'issue.write':
    case 'mcp.confirm':
      return {
        text: `The MCP client can call ${toolName(detail)} once more with the same arguments, and the call runs.`,
        tone: 'danger',
      };
    default:
      return {
        text: `Says yes to ${actorText(approval.requestedBy)}, which goes ahead on its own. Vespiary can’t check what that does, so ${whatToRead(approval)}.`,
        tone: 'info',
      };
  }
};

/**
 * Pending approvals in the order to decide them: the one that expires first
 * first.
 *
 * @template {{ expiresAt: number }} T
 * @param {T[]} approvals - The approvals
 * @returns {T[]} A sorted copy
 */
export const byDeadline = approvals =>
  approvals.toSorted((a, b) => a.expiresAt - b.expiresAt);

/**
 * Where to read one approval on its own.
 *
 * @param {string} ref - The approval's ref
 * @returns {string} The dashboard path
 */
export const approvalPath = ref => `/approvals?ref=${encodeURIComponent(ref)}`;

/**
 * @param {Record<string,unknown>} detail - Declaration or call
 * @returns {"Jobs in the selected scope can start this server and call its tools under the listed policies." | "This job can call this tool again with different arguments without another prompt." | "The bridge forwards this call with the arguments shown."} The access summary displayed alongside an MCP permission choice.
 */
function mcpEffect(detail) {
  if (!detail.tool) {
    return 'Jobs in the selected scope can start this server and call its tools under the listed policies.';
  }
  return detail.policy === 'once'
    ? 'This job can call this tool again with different arguments without another prompt.'
    : 'The bridge forwards this call with the arguments shown.';
}

/**
 * @param {Record<string,any>} detail - Tool approval
 * @returns {string} The name shown for the requested tool, with a fallback for unnamed tools.
 */
const toolName = detail => detail.tool ?? 'the tool';
