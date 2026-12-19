import {
  addBody,
  doctorBody,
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
 * @param {boolean} named - Route addresses one member
 */
const routeInfo = named => {
  const base = named ? `${V1}/orchestrators/:id` : `${V1}/orchestrator`;
  const suffix = named ? '' : 'Main';
  const common = {
    tag: 'Orchestrators',
    roles: ADMIN,
    ...(named ? { params: orchestratorIdParams } : {}),
  };
  const which = named ? 'an orchestrator' : 'the `main` orchestrator';

  return { base, suffix, common, which };
};
/**
 * @param {boolean} named - Route addresses one member
 * @returns {Operation[]} Terminal and recovery routes
 */
const terminal = named => {
  const { base, suffix, common, which } = routeInfo(named);
  return [
    {
      method: 'GET',
      path: `${base}/doctor`,
      id: `diagnoseOrchestrator${suffix}`,
      ...common,
      summary: `Inspect ${which} and preview recovery`,
    },
    {
      method: 'POST',
      path: `${base}/doctor`,
      id: `recoverOrchestrator${suffix}`,
      ...common,
      summary: `Run one doctor pass for ${which}`,
      description: 'Set retry to true to resume a paused recovery.',
      body: doctorBody,
    },
    {
      method: 'GET',
      path: `${base}/pane`,
      id: `getOrchestratorPane${suffix}`,
      ...common,
      summary: `Read the tmux pane of ${which}`,
      description:
        "A credential-masked snapshot from the node that runs it. Returns the last `lines` terminal lines, the saved exit snapshot or the latest headless turn. `view=chat` leaves out the CLI's input box, status line and hints at the bottom (Claude Code, Codex), unless a dialog or setup screen shows.",
      query: paneQuery,
    },
    {
      method: 'GET',
      path: `${base}/pane/stream`,
      id: `streamOrchestratorPane${suffix}`,
      ...common,
      summary: `Follow the terminal of ${which}`,
      description:
        'Server-sent JSON frames with mode, terminal columns when available, and redacted ANSI lines. Keep the first `keep` lines of the previous frame and replace the rest with `lines`. The first frame has `keep` zero. Returns 429 when the per-principal or server-wide stream limit is reached.',
      produces: 'sse',
    },
  ];
};
/**
 * The controls of one orchestrator: `/orchestrator/*` acts on `main`,
 * `/orchestrators/:id/*` on the one named.
 *
 * @param {boolean} named - Whether the path names the orchestrator
 * @returns {Operation[]} The status, pane, session and nudge routes
 */
const controls = named => {
  const { base, suffix, common, which } = routeInfo(named);
  return [
    {
      method: 'GET',
      path: `${base}/status`,
      id: `getOrchestratorStatus${suffix}`,
      ...common,
      summary: `Read the state of ${which}`,
      roles: READ,
      projects: 'whole',
    },
    ...terminal(named),
    ...Object.entries(SESSION).map(([action, [verb, summary]]) => ({
      method: /** @type {const} */ ('POST'),
      path: `${base}/${action}`,
      id: `${action}Orchestrator${suffix}`,
      ...common,
      summary: named ? `${verb} an orchestrator session` : summary,
      description: 'On the node that runs it.',
      body: /** @type {const} */ ('none'),
    })),
    {
      method: 'POST',
      path: `${base}/nudge`,
      id: `nudgeOrchestrator${suffix}`,
      ...common,
      summary: `Nudge ${which}`,
      description:
        'Types a one-line nudge, or `text`, into its pane; never while a dialog is open.',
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
