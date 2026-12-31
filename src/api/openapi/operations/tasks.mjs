import { plannedTasksQuery } from '#api/routes/planned-tasks.mjs';
import { idParams } from '#api/validation.mjs';
import {
  taskInput,
  taskMove,
  taskPatch,
  taskStart,
} from '#services/tasks/write.mjs';

import { V1 } from '../constants.mjs';
import { ADMIN, READ } from '../roles.mjs';

/** @import { Operation } from '../types.d.ts' */

/**
 * The tasks people write down.
 *
 * @type {Operation[]}
 */
export const TASK_OPERATIONS = [
  {
    method: 'GET',
    path: `${V1}/tasks/planned`,
    id: 'listPlannedTasks',
    tag: 'Tasks',
    summary: 'List the tasks written down',
    description:
      'The open tasks by project, in their order, then those done or left out, the latest first. `state` says how far each is, worked out from its jobs: `todo`, `queued`, `running`, `review`, `landing`, `needs-you`, `done` or `left-out`; `reason` says why one needs you, and `workId` is the job the state comes from. `startable` is true when nothing about the task itself keeps it from being started. `open` counts the open tasks under the filters, and `total` all of them. `q` looks in titles and texts.',
    roles: READ,
    projects: 'scoped',
    query: plannedTasksQuery,
  },
  {
    method: 'GET',
    path: `${V1}/tasks/planned/:id`,
    id: 'getPlannedTask',
    tag: 'Tasks',
    summary: 'Read one task',
    roles: READ,
    projects: 'scoped',
    params: idParams,
  },
  {
    method: 'POST',
    path: `${V1}/tasks/planned`,
    id: 'addTask',
    tag: 'Tasks',
    summary: 'Write a task down',
    description: `It goes to the end of its project's list, and nothing runs until somebody starts it. \`issue\` takes a number such as \`#12\` or the address of an issue of the project, and a project has each issue once. \`person\` names who does it, which takes the right to steer work; Vespiary never starts such a task. Writing takes the right to post requests in the project.`,
    roles: ADMIN,
    action: 'request',
    personOnly: true,
    projects: 'scoped',
    body: taskInput,
    status: 201,
  },
  {
    method: 'PATCH',
    path: `${V1}/tasks/planned/:id`,
    id: 'updateTask',
    tag: 'Tasks',
    summary: 'Change a task, or close or reopen it',
    description: `\`revision\` is the one you read: a task that changed since is a 409. \`stage\` marks it \`done\`, leaves it out as \`dropped\`, or opens it again, which lets it be started again. A task with a job still at work cannot be closed. Whoever may steer work changes every task; whoever added one changes and leaves it out until it is started; whoever it is assigned to marks it done.`,
    roles: ADMIN,
    action: 'request',
    personOnly: true,
    projects: 'scoped',
    params: idParams,
    body: taskPatch,
  },
  {
    method: 'POST',
    path: `${V1}/tasks/planned/:id/move`,
    id: 'moveTask',
    tag: 'Tasks',
    summary: 'Move a task in its project’s list',
    description: `\`to\` is \`top\`, \`up\` or \`down\`. It takes the right to steer work in the project.`,
    roles: ADMIN,
    person: 'may `steer` in the project',
    personOnly: true,
    projects: 'scoped',
    params: idParams,
    body: taskMove,
  },
  {
    method: 'POST',
    path: `${V1}/tasks/planned/:id/start`,
    id: 'startTask',
    tag: 'Tasks',
    summary: 'Start a task',
    description: `Queues one job with the task's text, so a second start is a 409. It takes the right to steer work and to change the queue in the project. The job counts as asked for by whoever starts it and by everybody who wrote the task: the orchestrator approves its landing only when each of them may. A project where nothing would land the work answers 409 with what to turn on.`,
    roles: ADMIN,
    person: 'may `steer` in the project',
    personOnly: true,
    projects: 'scoped',
    params: idParams,
    body: taskStart,
  },
];
