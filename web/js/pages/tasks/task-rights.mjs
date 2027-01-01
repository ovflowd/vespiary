import { may } from '../../lib/rights.mjs';
import { authState } from '../../lib/session.mjs';

/** @returns {string | null} The signed-in person, if the caller is one */
export const me = () => authState.value?.user?.person?.id ?? null;

/**
 * @param {any} project - The task's project
 * @returns {boolean} Whether a person can publish issues here
 */
const canPublish = project =>
  Boolean(
    me() &&
    project?.sourceKind === 'git' &&
    project.providerOverrides?.issues?.writes &&
    may('steer', project)
  );

/**
 * What the signed-in caller may do with a task, as the server decides it.
 *
 * @param {any} task - A task of GET /tasks/planned
 * @param {any} [project] - Its project
 * @returns {{ edit: boolean, steer: boolean, start: boolean, publish: boolean, finish: boolean }}
 * Whether they may change it, order and close it, start it, and mark it done
 */
export const taskRights = (task, project) => {
  const person = me();
  const steer = may('steer', project);
  const request = may('request', project);
  const own =
    request &&
    person !== null &&
    task.createdBy === `person:${person}` &&
    !task.jobId &&
    !task.goalStarted &&
    task.stage !== 'done';

  return {
    edit: steer || own,
    steer,
    publish: !task.issue && canPublish(project),
    start: steer && may('queue', project),
    finish: steer || (request && person !== null && task.personId === person),
  };
};
