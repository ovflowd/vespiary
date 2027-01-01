/**
 * Whose words the title and text of an issue or pull request are: the account
 * that wrote it and every account that changed it. Comments change neither.
 * Anything the host leaves unsaid makes the answer null, never a shorter list.
 */

/** @import { ForgeRequest, IssueRepository } from './types.d.ts' */
/** @typedef {{ repo: IssueRepository, request: ForgeRequest }} Adapter */
/** @typedef {'issue' | 'pull'} WrittenKind */

/** Pages of system notes read on GitLab. */
const NOTE_PAGES = 5;
const NOTES = 100;

const ACTOR = '{... on User { databaseId }}';

/** How GitLab's note on a copy of an issue starts. */
const COPIED = /^(?:cloned|moved) from /;

/**
 * @param {WrittenKind} kind - What is asked about
 * @returns {string} The GraphQL query for its author and editors. A moved issue
 * may have lost its history, so a move is asked about too
 */
const githubQuery = kind => {
  const field = kind === 'issue' ? 'issue' : 'pullRequest';
  const events =
    kind === 'issue'
      ? '[RENAMED_TITLE_EVENT, TRANSFERRED_EVENT]'
      : '[RENAMED_TITLE_EVENT]';

  return `query($owner: String!, $name: String!, $number: Int!) {
    repository(owner: $owner, name: $name) {
      item: ${field}(number: $number) {
        author ${ACTOR}
        lastEditedAt
        editor ${ACTOR}
        userContentEdits(first: 100) {
          pageInfo { hasNextPage }
          nodes { editor ${ACTOR} }
        }
        timelineItems(first: 100, itemTypes: ${events}) {
          pageInfo { hasNextPage }
          nodes { __typename ... on RenamedTitleEvent { actor ${ACTOR} } }
        }
      }
    }
  }`;
};

/**
 * @param {any[]} actors - Accounts the host named
 * @param {(actor: any) => unknown} number - The number of one
 * @returns {string[] | null} Their numbers, each once, or null when one has none
 */
const numbers = (actors, number) => {
  const ids = actors.map(number);

  return ids.every(id => Number.isSafeInteger(id) && Number(id) > 0)
    ? [...new Set(ids.map(String))]
    : null;
};

/**
 * @param {any} item - The issue or pull request as GraphQL gave it
 * @returns {string[] | null} Who wrote or changed its title or text
 */
const githubActors = item => {
  const { userContentEdits: edits, timelineItems: events } = item ?? {};

  if (
    edits?.pageInfo.hasNextPage !== false ||
    events?.pageInfo.hasNextPage !== false ||
    events.nodes.some(
      (/** @type {any} */ node) => node.__typename !== 'RenamedTitleEvent'
    ) ||
    // Edited, with no record of by whom.
    (item.lastEditedAt && edits.nodes.length === 0)
  ) {
    return null;
  }

  const actors = [
    item.author,
    ...(item.lastEditedAt ? [item.editor] : []),
    ...edits.nodes.map((/** @type {any} */ node) => node.editor),
    ...events.nodes.map((/** @type {any} */ node) => node.actor),
  ];

  return numbers(actors, actor => actor?.databaseId);
};

/**
 * @param {Adapter} adapter - Repository context
 * @param {WrittenKind} kind - Resource type
 * @param {string} key - Its number
 * @returns {Promise<string[] | null>} The accounts
 */
const githubWriters = async ({ repo, request }, kind, key) => {
  const [owner, name, ...rest] = repo.path.split('/');

  if (rest.length > 0) {
    return null;
  }

  const answer = await request('/../graphql', {
    method: 'POST',
    reads: true,
    permissions:
      kind === 'issue' ? { issues: 'read' } : { pull_requests: 'read' },
    body: {
      query: githubQuery(kind),
      variables: { owner, name, number: Number(key) },
    },
  });

  return answer?.errors ? null : githubActors(answer?.data?.repository?.item);
};

/**
 * GitLab says who changed a title or a text in a system note, and whoever any of
 * them is by counts. Their words are only read to trust less: the author of a
 * clone is whoever cloned it, and a copy may not hold the history of the text.
 *
 * @param {Adapter} adapter - Repository context
 * @param {WrittenKind} kind - Resource type
 * @param {string} key - Its number
 * @returns {Promise<string[] | null>} The accounts
 */
const gitlabWriters = async ({ request }, kind, key) => {
  const path = `/${kind === 'issue' ? 'issues' : 'merge_requests'}/${key}`;
  const item = await request(path);

  if (item?.imported) {
    return null;
  }

  const actors = [item?.author];

  for (let page = 1; page <= NOTE_PAGES; page += 1) {
    let total = Number.NaN;
    /** @param {number} count - How many notes there are in all */
    const counted = count => {
      total = count;
    };
    const rows = await request(`${path}/notes?per_page=${NOTES}&page=${page}`, {
      counted,
    });

    // GitLab takes the notes the account may not read out of a page after it
    // cut it, so only the count of them all says whether one is missing.
    const due = Math.min(NOTES, total - NOTES * (page - 1));

    if (!Array.isArray(rows) || rows.length !== due) {
      return null;
    }

    const system = rows.filter(row => row.system);

    if (system.some(row => COPIED.test(row.body))) {
      return null;
    }

    actors.push(...system.map(row => row.author));

    if (total <= NOTES * page) {
      return numbers(actors, actor => actor?.id);
    }
  }

  return null;
};

/**
 * @param {Adapter} adapter - Repository context
 * @param {WrittenKind} kind - Resource type
 * @param {string} key - Validated number
 * @returns {Promise<string[] | null>} The host's numbers of everyone who wrote
 * or changed the title or the text, or null where the host does not say. Gitea
 * says neither who changed a text nor whether anybody did
 */
export const writersOf = async (adapter, kind, key) => {
  const read = { github: githubWriters, gitlab: gitlabWriters, gitea: null }[
    adapter.repo.host
  ];

  if (!read) {
    return null;
  }

  const ids = await read(adapter, kind, key);

  return ids;
};
