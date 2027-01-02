import { idParams } from '#api/validation.mjs';
import {
  goalInput,
  goalPatch,
  goalStart,
  goalsQuery,
} from '#services/tasks/goals.mjs';

import { V1 } from '../constants.mjs';
import { ADMIN, READ } from '../roles.mjs';

/** @import { Operation } from '../types.d.ts' */

/**
 * The goals that group tasks.
 *
 * @type {Operation[]}
 */
export const TASK_GOAL_OPERATIONS = [
  {
    method: 'GET',
    path: `${V1}/tasks/goals`,
    id: 'listTaskGoals',
    tag: 'Tasks',
    summary: 'List the goals',
    description: `A page of the goals that are not done, running ones first, or with \`state=done\` those done. Each has its \`stage\`: \`draft\` until somebody starts it, \`open\` while Vespiary works through it, \`paused\` or \`done\`, and a \`reason\` when it is paused or nothing of it starts. \`total\` counts its tasks without those left out, then \`done\`, \`running\`, \`needsYou\` and \`leftOut\`. The page’s \`needsYou\` counts open tasks needing attention across all matching goals. \`grouped\` counts the tasks of all goals by stage, and \`finished\` the goals done. An orchestrator gets no titles, texts or reasons.`,
    roles: READ,
    projects: 'scoped',
    query: goalsQuery,
  },
  {
    method: 'GET',
    path: `${V1}/tasks/goals/:id`,
    id: 'getTaskGoal',
    tag: 'Tasks',
    summary: 'Read one goal with its tasks',
    description:
      'The goal and its `tasks` in their order, each with `waits`, which says why Vespiary does not start it yet, if something besides its state does. `elsewhere` has the tasks they wait for that have left the goal.',
    roles: READ,
    projects: 'scoped',
    params: idParams,
  },
  {
    method: 'POST',
    path: `${V1}/tasks/goals`,
    id: 'addTaskGoal',
    tag: 'Tasks',
    summary: 'Write a goal down',
    description: `A goal groups tasks of one project, and nothing runs until somebody starts it. Tasks are added with \`goal\` on the task. Its \`body\` is told to each job of the goal. It takes the right to post requests in the project, which has at most 100 goals that are not done.`,
    roles: ADMIN,
    action: 'request',
    personOnly: true,
    projects: 'scoped',
    body: goalInput,
    status: 201,
  },
  {
    method: 'PATCH',
    path: `${V1}/tasks/goals/:id`,
    id: 'updateTaskGoal',
    tag: 'Tasks',
    summary: 'Change the words of a goal',
    description: `\`revision\` is the one you read: a goal that changed since is a 409. Whoever may steer work changes every goal, others their own until it is started. Changing the title or body of a running goal pauses it until it is started again.`,
    roles: ADMIN,
    action: 'request',
    personOnly: true,
    projects: 'scoped',
    params: idParams,
    body: goalPatch,
  },
  {
    method: 'DELETE',
    path: `${V1}/tasks/goals/:id`,
    id: 'removeTaskGoal',
    tag: 'Tasks',
    summary: 'Delete a goal',
    description:
      'Deletes no task: its tasks stay, in no goal, and jobs at work go on. Whoever may steer work deletes every goal, others their own until it is started.',
    roles: ADMIN,
    action: 'request',
    personOnly: true,
    projects: 'scoped',
    params: idParams,
  },
  {
    method: 'GET',
    path: `${V1}/tasks/goals/:id/start`,
    id: 'previewTaskGoalStart',
    tag: 'Tasks',
    summary: 'Read what starting a goal agrees to',
    description: `The goal's words and its open tasks with theirs, in order, each with its linked \`issue\`, the titles it waits for in \`after\` and a \`note\` when Vespiary will not start it. \`refusal\` says why it cannot be started, and \`plan\` stands for all that is shown. Characters nobody would see are written out as \`\\uXXXX\`. It takes what Start takes.`,
    roles: ADMIN,
    person: 'may `steer` in the project',
    personOnly: true,
    projects: 'scoped',
    params: idParams,
  },
  {
    method: 'POST',
    path: `${V1}/tasks/goals/:id/start`,
    id: 'startTaskGoal',
    tag: 'Tasks',
    summary: 'Start or resume a goal',
    description: `\`plan\` is the one you read: anything that changed since is a 409. It takes the right to steer work and to change the queue in the project. Vespiary then starts the open tasks in their order, one job each, as the caller, whose rights it checks again before each one. A task starts once the tasks it needs are done, which for work that writes means landed, and no other started task of the project still waits for a place in the queue. Tasks added from issues or assigned to a person are never started this way. A task whose job failed is started once more, and Vespiary starts at most 100 tasks of a project a day. A job counts as asked for by the caller and by everybody whose words it is told. It may comment on and close a linked issue only when the caller is an owner and saw that link when they started the goal, or linked it themselves since.`,
    roles: ADMIN,
    person: 'may `steer` in the project',
    personOnly: true,
    projects: 'scoped',
    params: idParams,
    body: goalStart,
  },
  {
    method: 'POST',
    path: `${V1}/tasks/goals/:id/pause`,
    id: 'pauseTaskGoal',
    tag: 'Tasks',
    summary: 'Pause a goal',
    body: 'none',
    description:
      'Nothing more of it starts until it is started again. Jobs at work go on. It takes the right to steer work in the project.',
    roles: ADMIN,
    person: 'may `steer` in the project',
    personOnly: true,
    projects: 'scoped',
    params: idParams,
  },
];
