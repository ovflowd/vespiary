/** Who the jobs of a started goal are queued as, and whether they still may. */

import { hasErrorCode } from '#core/errors.mjs';

import { may } from '../permissions.mjs';
import { actingAs } from '../person-tokens.mjs';
import { lookup } from '../tokens.mjs';

/** @import { Actor, Project } from '../types.d.ts' */
/** @import { StoredGoal } from './goal-rows.mjs' */
/** @import { TaskDeps } from './types.d.ts' */

/** The command on the server, which may do everything. */
const SOCKET = 'cli';
const PERSON = /^person:(.+)$/;
/** The switches that open starting a task, which count for each later start. */
const START_BOXES = ['jobs:write', 'queue:write'];

/**
 * @param {TaskDeps} deps - The people
 * @param {string} id - Somebody
 * @returns {Promise<Awaited<ReturnType<TaskDeps['people']['get']>> | null>}
 * Them, or null once they are gone
 */
const findPerson = async ({ people }, id) => {
  try {
    const person = await people.get(id, { idOnly: true });

    return person;
  } catch (error) {
    if (!hasErrorCode(error, 'E_NOT_FOUND')) {
      throw error;
    }

    return null;
  }
};

/**
 * Rights are read again before every start: whoever started a goal can lose
 * them, and so can the token they did it with.
 *
 * @param {TaskDeps} deps - The people and tokens
 * @param {StoredGoal} goal - A started goal
 * @param {Project} project - Its project
 * @returns {Promise<{ actor: Actor } | { refusal: string }>} Who its next job
 * is queued as, or why none is
 */
export const starterOf = async (deps, goal, project) => {
  const actor = { referenceScope: [project.id], tokenId: undefined };

  if (goal.startedBy === SOCKET) {
    return {
      actor: { ...actor, by: SOCKET, authorizeIssueDelivery: true },
    };
  }

  const id = PERSON.exec(goal.startedBy ?? '')?.[1];
  let person = null;

  if (id) {
    person = await findPerson(deps, id);
  }

  if (person && goal.startedToken) {
    const token = await lookup(deps, goal.startedToken);

    if (token?.person?.id !== person.id) {
      return {
        refusal:
          'The token this goal was started with no longer works. Start it again.',
      };
    }

    person = actingAs(token.person, token, START_BOXES);
  }

  if (!person) {
    return {
      refusal: 'Whoever started this goal is gone. Start it again.',
    };
  }

  if (
    !may(person, 'steer', { project }) ||
    !may(person, 'queue', { project })
  ) {
    return {
      refusal: `${person.name} may no longer start work in ${project.name}. Somebody who may has to start this goal again.`,
    };
  }

  return {
    actor: {
      ...actor,
      by: `person:${person.id}`,
      ...(goal.startedToken && { tokenId: goal.startedToken }),
      authorizeIssueDelivery: person.roles.includes('owner'),
    },
  };
};
