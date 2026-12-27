import { useEffect, useState } from 'preact/hooks';

import { api } from './api.mjs';
import { CHAT_KINDS, PERSON_ACTIONS, ROLE_ACTIONS } from './constants.mjs';
import { pageAllowed } from './rights.mjs';
import { authState } from './session.mjs';

/** @import { AuthState } from '../types.d.ts' */
/** @typedef {{id:string, name:string, roles:string[]}} Person */
/** @typedef {Map<string, Person>} Directory */

/** Load only the fields needed to identify people in the dashboard.
 * @param {AbortSignal} signal - Cancel when the last consumer leaves
 * @returns {Promise<Directory>} Current people by id
 */
const loadPeople = async signal => {
  const { people } = await api.get('/people', { signal });
  const result = new Map();
  for (const { id, name, roles } of people) {
    if (typeof id === 'string' && name && Array.isArray(roles)) {
      result.set(id, { id, name, roles });
    }
  }
  return result;
};

/** @type {WeakMap<AuthState, {users:number, controller:AbortController, data:Promise<Directory>}>} */
const active = new WeakMap();

/**
 * Share a single lookup across visible rows, scoped to the viewer. A failed
 * lookup leaves the original labels in place.
 * @param {boolean} needed - Whether this view references any people
 * @returns {Directory|undefined} Current people for a permitted viewer
 */
export const usePeople = needed => {
  const viewer = needed && pageAllowed('/people') ? authState.value : null;
  const [loaded, setLoaded] = useState(
    /** @type {{viewer:AuthState, people:Directory}|undefined} */ (undefined)
  );
  useEffect(() => {
    if (!viewer) {
      return undefined;
    }
    let entry = active.get(viewer);
    if (!entry) {
      const controller = new AbortController();
      entry = { users: 0, controller, data: loadPeople(controller.signal) };
      active.set(viewer, entry);
    }
    entry.users++;
    let mounted = true;
    const data = entry.data;
    /** Ignore a stale response after sign-out or navigation. */
    const update = async () => {
      const people = await data.catch(() => null);
      if (mounted && people) {
        setLoaded({ viewer, people });
      }
    };
    void update();
    return () => {
      mounted = false;
      if (--entry.users === 0) {
        entry.controller.abort();
        active.delete(viewer);
      }
    };
  }, [viewer]);
  return loaded?.viewer === viewer ? loaded.people : undefined;
};

/** What each permission lets a person do. */
const ACTION_WORDS = /** @type {Record<string, string>} */ ({
  ask: 'ask questions',
  request: 'request work',
  approve: 'decide approvals',
  queue: 'steer the queue',
  steer: 'answer jobs',
  operate: 'run machines and queues',
  manage: 'manage projects and people',
  own: 'choose admins and delete projects',
  land: 'approve landings',
});

const listFormat = new Intl.ListFormat('en-GB', { type: 'conjunction' });

/** @param {string} what - A kind of thing
 * @param {string[]} names - Those a person is limited to
 * @returns {string} e.g. `the projects api and web`, or `no project` */
const named = (what, names) =>
  names.length === 0
    ? `no ${what}`
    : `the ${what}${names.length === 1 ? '' : 's'} ${listFormat.format(names)}`;

/**
 * Where rights of a person's own hold. An empty list allows nothing, so it is
 * said on its own instead of left out.
 *
 * @param {any} own - Permissions from GET /people
 * @returns {string} e.g. `, only in groups, but for no project`
 */
const limitsText = own => {
  /** @type {[string, string, string[]][]} */
  const lists = [
    ['in', 'channel', own.channels],
    ['for', 'project', own.projects],
  ];
  const scopes = lists.filter(([, , names]) => names);
  /**
   * @param {boolean} empty - Whether to take the lists that allow nothing
   * @returns {string[]} The selected permission lists, including empty lists if requested.
   */
  const phrases = empty =>
    scopes
      .filter(([, , names]) => (names.length === 0) === empty)
      .map(([word, what, names]) => `${word} ${named(what, names)}`);
  const only = phrases(false);
  if (own.chats.length < CHAT_KINDS.length) {
    only.unshift(own.chats[0] === 'dm' ? 'in direct messages' : 'in groups');
  }
  const never = phrases(true);

  return [
    only.length > 0 && `, only ${listFormat.format(only)}`,
    never.length > 0 && `, but ${listFormat.format(never)}`,
  ]
    .filter(Boolean)
    .join('');
};

/**
 * @param {string[]} actions - Permissions
 * @returns {string} What they let somebody do
 */
const doesText = actions =>
  actions.length === 0
    ? 'only read the dashboard'
    : listFormat.format(actions.map(action => ACTION_WORDS[action] ?? action));

/**
 * What a person can do and where, in a sentence. Somebody in several groups
 * gets one part for each: added up, they would claim every action everywhere.
 * Nothing limits an owner of the server.
 *
 * @param {any} person - A person from GET /people
 * @returns {string} Such as "Can ask questions and send requests, only in
 * direct messages and for the project web. Set for this person, not by a role."
 */
export const permissionsText = person => {
  if (person.roles.includes('owner')) {
    return 'Can do everything, in every project.';
  }

  const own = person.permissions ?? {
    chats: CHAT_KINDS,
    channels: null,
    projects: null,
  };

  if (!person.permissions && !person.groups) {
    const actions = PERSON_ACTIONS.filter((/** @type {string} */ action) =>
      person.roles.some((/** @type {string} */ role) =>
        ROLE_ACTIONS[role]?.includes(action)
      )
    );

    return `Can ${doesText(actions)}.`;
  }

  // `own` is what versions before groups are told, which can be less.
  /** @type {any[]} */
  const groups = person.groups ?? [
    { group: null, permissions: own.actions, projects: own.projects },
  ];

  if (groups.length === 0) {
    return 'Can do nothing, not even read, while in no group.';
  }

  const set = groups.every(({ group }) => group === null)
    ? ' Set for this person, not by a role.'
    : '';

  if (groups.length === 1) {
    const [{ permissions, projects, projectNames }] = groups;
    const limits = limitsText({ ...own, projects: projectNames ?? projects });

    return `Can ${doesText(permissions)}${limits}.${set}`;
  }

  const parts = groups.map(({ permissions, projects, projectNames }) => {
    const names = projectNames ?? projects;
    const where = names ? `for ${named('project', names)}` : 'in every project';

    return `${doesText(permissions)} ${where}`;
  });

  const chats = limitsText({ ...own, projects: null });

  return `Can ${parts.join('; ')}${chats}.${set}`;
};
