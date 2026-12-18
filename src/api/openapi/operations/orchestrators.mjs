import {
  addBody,
  orchestratorIdParams,
  nudgeBody,
  paneQuery,
  updateBody,
} from '#orchestrator/routes.mjs';

import { V1 } from '../constants.mjs';
import { ADMIN, READ } from '../roles.mjs';

/** @import { Operation } from '../types.d.ts' */

const SESSION = {
  start: ['Start', 'Start the orchestrator session'],
  stop: ['Stop', 'Stop the orchestrator session'],
  restart: ['Restart', 'Restart the orchestrator session'],
};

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
  const params = named ? { params: orchestratorIdParams } : {};
  const which = named ? 'an orchestrator' : 'the `main` orchestrator';

  return [
    {
      method: 'GET',
      path: `${base}/status`,
      id: `getOrchestratorStatus${suffix}`,
      tag: 'Orchestrators',
      summary: `Read the state of ${which}`,
      roles: READ,
      projects: 'whole',
      ...params,
    },
    {
      method: 'GET',
      path: `${base}/pane`,
      id: `getOrchestratorPane${suffix}`,
      tag: 'Orchestrators',
      summary: `Read the tmux pane of ${which}`,
      description:
        "Its last `lines` lines, from the node that runs it. A headless orchestrator has no pane. `view=chat` leaves out the CLI's input box, status line and hints at the bottom (Claude Code, Codex), unless a dialog or setup screen shows.",
      roles: ADMIN,
      ...params,
      query: paneQuery,
    },
    ...Object.entries(SESSION).map(([action, [verb, summary]]) => ({
      method: /** @type {const} */ ('POST'),
      path: `${base}/${action}`,
      id: `${action}Orchestrator${suffix}`,
      tag: 'Orchestrators',
      summary: named ? `${verb} an orchestrator session` : summary,
      description: 'On the node that runs it.',
      roles: ADMIN,
      ...params,
      body: /** @type {const} */ ('none'),
    })),
    {
      method: 'POST',
      path: `${base}/nudge`,
      id: `nudgeOrchestrator${suffix}`,
      tag: 'Orchestrators',
      summary: `Nudge ${which}`,
      description:
        'Types a one-line nudge, or `text`, into its pane; never while a dialog is open.',
      roles: ADMIN,
      ...params,
      body: nudgeBody,
    },
  ];
};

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
