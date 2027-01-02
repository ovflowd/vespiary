import { may } from '../../lib/rights.mjs';
import { authState } from '../../lib/session.mjs';
import { readPreference, writePreference } from '../../lib/storage.mjs';

/** @returns {string | null} Last successful task destination for this viewer */
export const lastProject = () => readPreference(`tasks.project.${me()}`);

/** @param {string} name - The project a task was added to
 * @returns {void} */
export const rememberProject = name =>
  writePreference(`tasks.project.${me()}`, name);

/** @returns {string | null} The signed-in person, if the caller is one */
export const me = () => authState.value?.user?.person?.id ?? null;

/**
 * @param {any} project - The task's project
 * @returns {boolean} Whether the project allows issue writes
 */
const issueWrites = project =>
  project?.sourceKind === 'git' && project.providerOverrides?.issues?.writes;

/**
 * What the signed-in caller may do with a task, as the server decides it.
 *
 * @param {any} task - A task of GET /tasks/planned
 * @param {any} [project] - Its project
 * @returns {{ edit: boolean, steer: boolean, start: boolean, publish: boolean, finish: boolean }}
 * Whether they may change it, order and close it, start it, publish an issue or mark it done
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
    publish: Boolean(steer && person && !task.issue && issueWrites(project)),
    start: steer && may('queue', project),
    finish: steer || (request && person !== null && task.personId === person),
  };
};
