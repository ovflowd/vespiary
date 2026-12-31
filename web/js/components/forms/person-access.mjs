import { api } from '../../lib/api.mjs';
import { CHAT_KINDS } from '../../lib/constants.mjs';
import { isAdmin } from '../../lib/rights.mjs';

/** @import { Pick } from './role-picker.mjs' */

/**
 * A list of actions of a person's own, instead of roles.
 *
 * @typedef {object} OwnList
 * @property {string[]} actions - What they may do
 * @property {string[] | null} projects - Projects, or null for all
 */

/**
 * The chats a person is heard in.
 *
 * @typedef {object} ChatLimits
 * @property {string[]} chats - dm, group
 * @property {string[] | null} channels - Channel ids, or null for all
 */

/**
 * @typedef {object} Draft
 * @property {string} name - Name
 * @property {Pick[]} groups - Roles, each in every project or in some
 * @property {string[]} aliases - Other names
 * @property {string} description - What the orchestrator reads about them
 * @property {OwnList | null} own - Their own list of actions, or null
 * @property {ChatLimits} limits - The chats they are heard in
 * @property {Record<string, string[]>} identities - Chat ids by platform
 */

/** The group each of the old roles is. */
const GROUP_OF_ROLE = /** @type {Record<string, string>} */ ({
  owner: 'owner',
  approver: 'approver',
  member: 'triage',
  observer: 'read',
});

const ROLE_GROUPS = new Set(Object.values(GROUP_OF_ROLE));

/**
 * @param {any} person - The person as loaded, if any
 * @returns {boolean} Whether their groups say more than roles can, so that the
 * server refuses them a list of their own
 */
export const beyondRoles = person =>
  Boolean(person) &&
  ((person.groups ?? []).length === 0 ||
    person.groups.some(
      (/** @type {any} */ { group, projects }) =>
        group !== null && (projects !== null || !ROLE_GROUPS.has(group))
    ));

/**
 * The roles to tick at first. A list of their own gives way to what their roles
 * say.
 *
 * @param {any} person - The person to edit, if any
 * @returns {Pick[]} The roles
 */
const initialGroups = person => {
  if (!person) {
    return [{ group: 'triage', projects: null }];
  }

  return (person.groups ?? []).flatMap(
    (/** @type {any} */ { group, projects }) =>
      group === null
        ? person.roles.map((/** @type {string} */ role) => ({
            group: GROUP_OF_ROLE[role],
            projects: null,
          }))
        : [{ group, projects }]
  );
};

/**
 * @param {any} person - The person to edit, if any
 * @returns {OwnList | null} The permissions set for them alone, where they
 * hold such a list
 */
const ownList = person => {
  const stored = person?.permissions;
  // A list from before roles is a group with no name.
  const listed = person?.groups?.some(
    (/** @type {any} */ item) => item.group === null
  );

  return listed && stored
    ? { actions: [...stored.actions], projects: stored.projects }
    : null;
};

/**
 * The form's starting values: the person's, or a newcomer's.
 *
 * @param {any} person - The person to edit, if any
 * @returns {Draft} The draft
 */
export const initialDraft = person => {
  const stored = person?.permissions;

  return {
    name: person?.name ?? '',
    groups: initialGroups(person),
    aliases: person?.aliases ?? [],
    description: person?.description ?? '',
    own: ownList(person),
    limits: {
      chats: [...(stored?.chats ?? CHAT_KINDS)],
      channels: stored?.channels ?? null,
    },
    identities: structuredClone(person?.identities ?? {}),
  };
};

/**
 * Whether a value is the one a person was loaded with.
 *
 * @param {unknown} value - The edited value
 * @param {unknown} loaded - The loaded one
 * @returns {boolean} True when it is
 */
const same = (value, loaded) =>
  JSON.stringify(value) === JSON.stringify(loaded ?? null);

/**
 * @param {ChatLimits} limits - The chats ticked
 * @returns {boolean} Whether they leave any chat or channel out
 */
const isLimited = limits =>
  limits.channels !== null ||
  CHAT_KINDS.some(kind => !limits.chats.includes(kind));

/**
 * What an edit says a person may do, and nothing when that did not change: the
 * server keeps what is stored.
 *
 * @param {any} person - The person as loaded
 * @param {Draft} draft - The edited draft
 * @returns {Record<string, unknown>} What to send of it
 */
const accessOfEdit = (person, draft) => {
  const loaded = initialDraft(person);
  const relimited = !same(draft.limits, loaded.limits);

  if (draft.own) {
    return same(draft.own, loaded.own) && !relimited
      ? {}
      : { permissions: { ...draft.own, ...draft.limits } };
  }

  const unlisted = Boolean(loaded.own);

  return {
    ...(unlisted || !same(draft.groups, loaded.groups)
      ? { groups: draft.groups }
      : {}),
    ...(unlisted || relimited ? { permissions: draft.limits } : {}),
  };
};

/**
 * @param {Pick[]} list - Roles
 * @param {string | null} place - A project, null for every project
 * @returns {string[]} Those held in that place
 */
const heldIn = (list, place) =>
  list
    .filter(({ projects }) =>
      place === null ? projects === null : projects?.includes(place)
    )
    .map(({ group }) => group)
    .toSorted();

/**
 * Sets the roles of somebody place by place, which is all that someone who is
 * no owner may change of them.
 *
 * @param {any} person - The person as loaded
 * @param {Pick[]} groups - Their roles as edited, projects by id
 * @returns {Promise<void>}
 */
const savePlaces = async (person, groups) => {
  const loaded = initialDraft(person).groups;
  // Every project first: it says what each project may still be given.
  const places = [
    null,
    ...new Set([...loaded, ...groups].flatMap(item => item.projects ?? [])),
  ];

  for (const project of places) {
    const wanted = heldIn(groups, project);

    if (!same(wanted, heldIn(loaded, project))) {
      await api.put(`/people/${encodeURIComponent(person.id)}/groups`, {
        project,
        groups: wanted,
      });
    }
  }
};

/**
 * Saves the draft: POST /people for a new person, PATCH /people/:id for an
 * owner's edit, and their roles alone for anyone else's.
 *
 * @param {any} person - The person as loaded, if editing
 * @param {Draft} draft - The form's values
 * @returns {Promise<any>} The saved person
 */
export const save = async (person, draft) => {
  const { name, groups, own, limits, identities, ...about } = draft;
  const body = {
    ...about,
    name: name.trim(),
    description: draft.description.trim(),
    ...(isAdmin() && { identities }),
  };

  if (!person) {
    return api.post('/people', {
      ...body,
      ...(own ? { permissions: { ...own, ...limits } } : { groups }),
      ...(!own && isLimited(limits) && { permissions: limits }),
    });
  }

  if (isAdmin()) {
    return api.patch(`/people/${encodeURIComponent(person.id)}`, {
      ...body,
      ...accessOfEdit(person, draft),
    });
  }

  await savePlaces(person, groups);

  return { ...person, groups };
};
