/** Checks the state saved on each task against the one its jobs give now. */

import assert from 'node:assert/strict';

/** @import { TestServices } from '#test/types.d.ts' */
/** @import { TaskView } from '#services/tasks/types.d.ts' */

/**
 * @param {Omit<TaskView, 'body'>} task - A task as shown
 * @returns {unknown[]} What of it is saved
 */
const saved = ({ title, stage, state, reason, workId, startable }) => [
  title,
  stage,
  state,
  reason,
  workId,
  startable,
];

/**
 * @param {TestServices} t - The services
 * @returns {Promise<void>}
 * @throws When the list and a task on its own disagree
 */
export const assertSaved = async t => {
  const { tasks } = t.services;
  const page = await tasks.list({ scope: null, limit: 100 });
  const listed = [];
  const computed = [];

  for (const task of page.tasks) {
    const alone = await tasks.view(task.id);
    listed.push(saved(task));
    computed.push(saved(alone));
  }

  assert.deepEqual(listed, computed);
};
