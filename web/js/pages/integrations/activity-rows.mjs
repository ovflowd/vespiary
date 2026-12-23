import { providerLabel, sentenceCase } from '../../lib/format.mjs';
import { CATEGORIES } from './sections.mjs';

/** @import { LogRow, Part } from '../../components/log-table.mjs' */

/** What an event is called, also by the outcome of a login tool's install. */
const EVENTS = /** @type {Record<string, string>} */ ({
  save: 'Changed',
  scope: 'Changed',
  set: 'Changed',
  update: 'Updated',
  create: 'Added',
  add: 'Added',
  delete: 'Removed',
  remove: 'Removed',
  rm: 'Removed',
  install: 'Installed',
  installed: 'Installed',
  rollback: 'Rolled back',
  'sign-in': 'Signed in',
  'pull requested': 'Download requested',
  'install · requested': 'Install requested',
  'install · success': 'Installed',
  'install · present': 'Already installed',
  'install · busy': 'Install refused',
});

/** What failed, where the action's own word does not say it. */
const FAILED = /** @type {Record<string, string>} */ ({
  pull: 'Download',
  save: 'Change',
  scope: 'Change',
  remove: 'Removal',
  approve: 'Approval',
});

/** What a record without a name is called, in a sentence's end. */
const UNNAMED = /** @type {Record<string, string>} */ ({
  agent: 'An account',
  git: 'A Git account',
  file: 'A file remote',
  ci: 'A runner pool',
});

const TOOLS = /** @type {Record<string, string>} */ ({
  gh: 'GitHub CLI',
  glab: 'GitLab CLI',
});

/** An id from `src/core/ids.mjs`. */
const ID = /^[a-z]{1,2}_[0-9a-hjkmnp-tv-z]{22}$/;

/**
 * @param {string} event - The recorded event, such as `failed pull`
 * @returns {{ text: string, failed: boolean }} It in words
 */
const eventOf = event => {
  const attempt = /^failed (.+)$/.exec(event)?.[1];
  if (attempt) {
    return {
      text: `${FAILED[attempt] ?? sentenceCase(attempt)} failed`,
      failed: true,
    };
  }
  const text = EVENTS[event];
  if (text) {
    return { text, failed: event === 'install · busy' };
  }
  return event.startsWith('install · ')
    ? { text: 'Install failed', failed: true }
    : { text: sentenceCase(event), failed: event.endsWith('failed') };
};

/**
 * What an entry is about: the name it recorded, the one the record has now, or
 * else what kind of thing it was.
 *
 * @param {any} row - The entry
 * @param {Map<string, string>} names - Names by id
 * @returns {string} The name, never an id
 */
const nameOf = ({ name, data, category }, names) => {
  const recorded = data?.label ?? data?.name ?? names.get(name);
  if (typeof recorded === 'string' && recorded) {
    return recorded;
  }
  if (!ID.test(name)) {
    return category === 'agent' || category === 'git'
      ? (TOOLS[name] ?? providerLabel(name))
      : name;
  }
  return data?.provider
    ? `${providerLabel(data.provider)} account`
    : (UNNAMED[category] ?? 'An item');
};

/**
 * The version an entry changed, or the model where its name does not say it.
 *
 * @param {any} row - The entry
 * @param {string} name - What it is about
 * @returns {string} e.g. ` · 1 → 2`, or nothing
 */
const changeOf = ({ before, after }, name) => {
  const versions = [...new Set([before, after])].filter(
    version => version && version !== name
  );
  return versions.length > 0 ? ` · ${versions.join(' → ')}` : '';
};

/**
 * An entry of the installation history as a line of the log's table. A receipt
 * from before the history has no action, and does not say who.
 *
 * @param {any} row - The entry, with its category, event and versions
 * @param {Map<string, string>} names - Names by id
 * @returns {LogRow} The line
 */
export const toLogRow = (row, names) => {
  const { text, failed } = eventOf(row.event);
  const name = nameOf(row, names);
  const description = name + changeOf(row, name);
  /** @type {Part[] | undefined} */
  const author = row.action
    ? [
        {
          text: '',
          personId: row.actorPersonId ?? '',
          actor: row.actor,
          via: row.via,
        },
      ]
    : undefined;
  return {
    id: row.id ?? `${row.at} ${row.name} ${row.event}`,
    category: CATEGORIES[row.category] ?? sentenceCase(row.category),
    event: text,
    description,
    parts: [description],
    author,
    level: failed ? 'error' : 'info',
    node:
      row.node === 'Installation'
        ? ''
        : (names.get(row.node) ?? 'Unknown node'),
    at: row.at,
    record: row.action
      ? {
          type: row.action,
          actor: row.actor,
          subject: row.target,
          data: row.data,
        }
      : row,
  };
};
