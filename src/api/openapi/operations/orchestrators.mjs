import {
  addBody,
  dropBody,
  orchestratorIdParams,
  nudgeBody,
  paneQuery,
  paneStreamQuery,
  updateBody,
} from '#orchestrator/routes.mjs';

import { V1 } from '../constants.mjs';
import { ADMIN, READ } from '../roles.mjs';

/** @import { Operation } from '../types.d.ts' */

const PANE_STREAM =
  'Supply both columns and rows to request a window size. attached indicates a tmux client controls sizing. Server-sent JSON frames with mode, terminal `columns` and `height` in cells when available, and redacted ANSI lines. Keep the first `keep` lines of the previous frame and replace the rest with `lines`. The first frame has `keep` zero. Returns 429 when the per-principal or server-wide stream limit is reached.';

const PRIVATE_CONSOLE =
  '403 while a private chat that the caller may not read is open, or was written in since the conversation in the console began, as the console shows what the orchestrator reads.';

const OPERATES = 'may `operate` in every project';

const SESSION = {
  start: ['Start', 'Start the orchestrator session'],
  stop: ['Stop', 'Stop the orchestrator session'],
  restart: ['Restart', 'Restart the orchestrator session'],
};

/**
 * @param
 * {{ base: string, suffix: string, which: string, common: Pick<Operation, 'tag' | 'roles' | 'params'> }}
 * orchestrator - Where its routes are, how they are named and what they share
 * @returns {Operation} The nudge route
 */
const nudge = ({ base, suffix, which, common }) => ({
  method: 'POST',
  path: `${base}/nudge`,
  id: `nudgeOrchestrator${suffix}`,
  ...common,
  summary: `Nudge ${which}`,
  description:
    'Types a one-line nudge, or `text`, into its pane. While the agent works it is queued (`queued: true`) and typed once free; never while a dialog is open. Only an owner may send `text`.',
  person: OPERATES,
  body: nudgeBody,
});

/**
 * The controls of one orchestrator: `/orchestrator/*` acts on `main`,
 * `/orchestrators/:id/*` on the one named.
 *
 * @param {boolean} named - Whether the path names the orchestrator
 * @returns {Operation[]} The status, pane, session and nudge routes
 */
const controls = named => {
  const base = named ? `${V1}/orchestrators/:id` : `${V1}/orchestrator`;
  const suffix = named ? '' : 'Main';
  const common = {
    tag: 'Orchestrators',
    roles: ADMIN,
    ...(named ? { params: orchestratorIdParams } : {}),
  };
  const which = named ? 'an orchestrator' : 'the `main` orchestrator';

  return [
    ...['status', 'doctor'].map(view => ({
      method: /** @type {const} */ ('GET'),
      path: `${base}/${view}`,
      id: `getOrchestrator${view === 'status' ? 'Status' : 'Doctor'}${suffix}`,
      ...common,
      summary: `Read the ${view === 'status' ? 'state' : 'automatic recovery state'} of ${which}`,
      roles: READ,
      projects: /** @type {const} */ ('whole'),
    })),
    {
      method: 'GET',
      path: `${base}/pane`,
      id: `getOrchestratorPane${suffix}`,
      ...common,
      summary: `Read the tmux pane of ${which}`,
      description: [
        "A credential-masked snapshot from the node that runs it. Includes `columns` and `height` in cells for a live tmux pane. Returns the last `lines` terminal lines, the saved exit snapshot or, in headless mode, the text of the running turn, else of the last one. `view=chat` leaves out the CLI's input box, status line and hints at the bottom (Claude Code, Codex), unless a dialog or setup screen shows.",
        PRIVATE_CONSOLE,
      ].join(' '),
      query: paneQuery,
    },
    {
      method: 'GET',
      path: `${base}/pane/stream`,
      query: paneStreamQuery,
      id: `streamOrchestratorPane${suffix}`,
      ...common,
      summary: `Follow the terminal of ${which}`,
      description: `${PANE_STREAM} ${PRIVATE_CONSOLE}`,
      produces: 'sse',
    },
    ...Object.entries(SESSION).map(([action, [verb, summary]]) => ({
      method: /** @type {const} */ ('POST'),
      path: `${base}/${action}`,
      id: `${action}Orchestrator${suffix}`,
      ...common,
      summary: named ? `${verb} an orchestrator session` : summary,
      description: 'On the node that runs it.',
      person: OPERATES,
      body: /** @type {const} */ ('none'),
    })),
    ...messages(base, suffix, common, which),
    nudge({ base, suffix, which, common }),
  ];
};

/**
 * @param {string} base - Route prefix
 * @param {string} suffix - Operation ID suffix
 * @param {Pick<Operation,'tag'|'roles'|'params'>} common - Shared permissions
 * @param {string} which - Instance description
 * @returns {Operation[]} Message controls
 */
const messages = (base, suffix, common, which) => [
  {
    method: 'GET',
    path: `${base}/messages`,
    id: `listOrchestratorMessages${suffix}`,
    ...common,
    summary: `List queued messages for ${which}`,
    description:
      'Returns IDs, kinds, character counts and delivery states. A message is typed at most once: an `unconfirmed` one is never typed again and stays until it is seen submitted or dropped.',
  },
  {
    method: 'POST',
    path: `${base}/messages/drop`,
    id: `dropOrchestratorMessage${suffix}`,
    ...common,
    summary: `Drop one queued message for ${which}`,
    body: dropBody,
  },
];

/** @type {Operation[]} */
export const ORCHESTRATOR_OPERATIONS = [
  ...controls(false),
  {
    method: 'GET',
    path: `${V1}/orchestrators`,
    id: 'listOrchestrators',
    tag: 'Orchestrators',
    summary: 'List the orchestrators',
    description:
      'Every orchestrator with its state, claims and usage today, and the routing.',
    roles: READ,
    projects: 'whole',
  },
  {
    method: 'POST',
    path: `${V1}/orchestrators`,
    id: 'addOrchestrator',
    tag: 'Orchestrators',
    summary: 'Add an orchestrator',
    description:
      'See "Several orchestrators" in the architecture guide for how they share the work.',
    roles: ADMIN,
    body: addBody,
  },
  {
    method: 'PATCH',
    path: `${V1}/orchestrators/:id`,
    id: 'updateOrchestrator',
    tag: 'Orchestrators',
    summary: 'Change an orchestrator',
    roles: ADMIN,
    params: orchestratorIdParams,
    headers: [
      {
        name: 'If-Match',
        description:
          'The current orchestrator settings revision returned in the fleet listing.',
      },
    ],
    body: updateBody,
  },
  {
    method: 'DELETE',
    path: `${V1}/orchestrators/:id`,
    id: 'removeOrchestrator',
    tag: 'Orchestrators',
    summary: 'Remove an orchestrator',
    description: '`main` can only be changed, never removed.',
    roles: ADMIN,
    params: orchestratorIdParams,
  },
  ...controls(true),
];
