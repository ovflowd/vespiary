import { invalid } from '#core/errors.mjs';

/** @import {ForgeRequest, IssueRepository, IssuePatch} from './types.d.ts' */

/**
 * Translate an issue update using only known repository endpoints.
 * @param {ForgeRequest} request - Authenticated repository request
 * @param {IssueRepository} repo - Forge identity
 * @param {string} key - Issue number
 * @param {IssuePatch} patch - Requested changes
 */
export const forgeUpdate = async (request, repo, key, patch) => {
  const { state, labels, assignee } = patch;
  const path = `/issues/${key}`;
  if (repo.host === 'gitlab') {
    await gitlabUpdate(request, path, patch);
    return;
  }
  if (repo.host === 'gitea' && labels) {
    const ids = await giteaLabels(request, labels);
    await request(`${path}/labels`, { method: 'PUT', body: { labels: ids } });
  }
  if (repo.host !== 'gitea' || state || assignee !== undefined) {
    await request(path, {
      method: 'PATCH',
      body: {
        state,
        labels: repo.host === 'github' ? labels : undefined,
        assignees: assigneesOf(assignee),
      },
    });
  }
};

/**
 * Gitea sets labels by ID, and lists at most 50 of them at a time.
 * @param {ForgeRequest} request - Authenticated repository request
 * @param {string[]} labels - Names
 * @returns {Promise<number[]>} Their IDs
 */
const giteaLabels = async (request, labels) => {
  const ids = new Map();
  for (
    let page = 1;
    page <= 100 && labels.some(label => !ids.has(label));
    page += 1
  ) {
    const found = await request(`/labels?limit=50&page=${page}`);
    if (!Array.isArray(found) || !found.length) {
      break;
    }
    for (const { name, id } of found) {
      ids.set(name, id);
    }
  }
  return labels.map(label => {
    const id = ids.get(label);
    if (!Number.isSafeInteger(id)) {
      throw invalid('A Gitea label was not found');
    }
    return id;
  });
};

/**
 * Preserve an omitted assignee while allowing an explicit clear.
 * @template T
 * @param {T|null|undefined} assignee - Host login or ID
 * @returns {T[] | undefined} Undefined to keep the assignee, empty to clear it.
 */
const assigneesOf = assignee => {
  if (assignee === undefined) {
    return undefined;
  }
  return assignee === null ? [] : [assignee];
};

const stateEvent = { open: 'reopen', closed: 'close' };

/**
 * GitLab issue mutations identify assignees by numeric user ID.
 * @param {ForgeRequest} request - Authenticated repository request
 * @param {string} path - Scoped issue endpoint
 * @param {IssuePatch} patch - Requested changes
 */
async function gitlabUpdate(request, path, { state, labels, assignee }) {
  if (labels?.some(label => label.includes(','))) {
    throw invalid('GitLab labels in issue updates cannot contain commas');
  }
  let id = /** @type {number|null|undefined} */ (
    assignee === null ? null : undefined
  );
  if (assignee) {
    const people = await request(
      `/../users?username=${encodeURIComponent(assignee)}`
    );
    id =
      Array.isArray(people) &&
      people.find(person => person.username === assignee)?.id;
    if (!Number.isSafeInteger(id)) {
      throw invalid('GitLab assignee was not found');
    }
  }
  await request(path, {
    method: 'PUT',
    body: {
      state_event: state && stateEvent[state],
      labels: labels?.join(','),
      assignee_ids: assigneesOf(id),
    },
  });
}
