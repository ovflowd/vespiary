/**
 * Whether an issue's title and text are all by people on Vespiary. Anything
 * short of proof for every account that wrote or changed them makes the issue
 * outside: its work then waits for a person.
 */

import { hasWriterLinks, writerOfHostAccount } from '../git-links.mjs';

/** @import { ServiceDeps } from '../types.d.ts' */
/** @import { IssueItem, IssueProvider } from './types.d.ts' */
/** @typedef {{ outside: boolean, people: string[] }} Written - Whether somebody
 * who is not on Vespiary may have written it, else the people who did */

const OUTSIDE = Object.freeze({ outside: true, people: [] });

/**
 * @param {IssueProvider} adapter - The host the item came from
 * @param {Pick<IssueItem, 'kind' | 'key'>} item - The issue or pull request
 * @returns {Promise<string[] | null>} The accounts that wrote it, or null when
 * the host does not answer in full
 */
const accountsOf = async (adapter, { kind, key }) => {
  if (kind !== 'issue' && kind !== 'pull') {
    return null;
  }

  try {
    const ids = await adapter.writers(kind, key);

    return ids;
  } catch {
    return null;
  }
};

/**
 * @param {ServiceDeps} deps - The store
 * @param {IssueProvider} adapter - The host the item came from
 * @param {Pick<IssueItem, 'kind' | 'key'>} item - The issue or pull request.
 * Read its text first: the host's record of editors only grows
 * @returns {Promise<Written>} Whose words it holds
 */
const writtenItem = async (deps, adapter, item) => {
  const { domain: host, endpoint } = adapter.repo;

  const provable = await hasWriterLinks(deps, host);

  if (!provable) {
    return OUTSIDE;
  }

  const ids = await accountsOf(adapter, item);

  if (!ids?.length) {
    return OUTSIDE;
  }

  const people = [];

  for (const accountId of ids) {
    const person = await writerOfHostAccount(deps, {
      host,
      endpoint,
      accountId,
    });

    if (!person) {
      return OUTSIDE;
    }

    people.push(person);
  }

  return { outside: false, people };
};

/**
 * @param {ServiceDeps} deps - The store
 * @param {IssueProvider} adapter - The host the items came from
 * @param {Pick<IssueItem, 'kind' | 'key'>[]} items - Issues and pull requests
 * @returns {Promise<Written>} Whose words they hold together
 */
export const writtenBy = async (deps, adapter, items) => {
  const people = new Set();

  for (const item of items) {
    const written = await writtenItem(deps, adapter, item);

    if (written.outside) {
      return OUTSIDE;
    }

    for (const person of written.people) {
      people.add(person);
    }
  }

  return { outside: false, people: [...people] };
};
