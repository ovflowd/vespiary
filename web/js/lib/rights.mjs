import { computed } from '@preact/signals';

import { authState } from './session.mjs';

/** @import { Right, Rights } from '../types.d.ts' */

/** @typedef {'admin'|'ask'|'request'|'approve'|'queue'|'steer'|'operate'|'manage'|'own'|'land'} RightName */

/** @typedef {{name?: string | null, permissions: string[], projects: string[] | null}} HeldGroup */

/** What a caller with no rights may do: read, at most. */
const NONE = /** @type {Rights} */ ({
  admin: false,
  actions: [],
  projects: null,
});

/**
 * Why a right is missing, as a disabled control's tooltip says it. The
 * person actions come from People: what someone may do in chat, they may do
 * here.
 */
export const DENIED = /** @type {Record<Right, string>} */ ({
  admin: 'Only an owner can do this.',
  ask: 'Your roles don’t let you ask. An owner can change them on the People page.',
  queue:
    'Your roles don’t let you change the queue. An owner can give you the queue permission on the People page.',
  approve:
    'Your roles don’t let you decide approvals. An owner can make you an approver on the People page.',
  request:
    'Your roles don’t let you post requests. An owner can give you the request permission on the People page.',
  steer:
    'Your roles don’t let you steer work. An owner can change them on the People page.',
  operate:
    'Your roles don’t let you run machines and queues. An owner can change them on the People page.',
  manage:
    'Your roles don’t let you manage projects and people. An owner can change them on the People page.',
  own: 'Your roles don’t let you delete projects. An owner can change them on the People page.',
  land: 'Your roles don’t let you approve landings. An owner can change them on the People page.',
});

/** Who may see a project's merge queue and add to it, any of these. */
export const QUEUE_OPERATORS = /** @type {Right[]} */ ([
  'steer',
  'operate',
  'manage',
]);

/** Who may cancel, park and reorder a project's jobs, any of these. */
export const QUEUE_RUNNERS = /** @type {Right[]} */ (['queue', 'operate']);

/** What no project's own group covers: only a group held everywhere does. */
export const EVERY_PROJECT = Object.freeze({});

/**
 * The pages only an owner opens: each manages updates, credentials or the
 * server. Pages that moved keep their old paths here too.
 */
const ADMIN_PAGES = [
  '/tunnel',
  '/primary',
  '/updates',
  '/integrations',
  '/accounts',
  '/git',
  '/setup',
];

/** The pages of who manages every project. */
const MANAGER_PAGES = [
  '/people',
  '/messaging',
  '/settings',
  '/system',
  '/security',
];

/**
 * The runner pools and each pool's own page, for who operates every project,
 * as `/integrations` is. What only an owner does there is left out.
 */
const OPERATOR_PAGES = ['/runners', '/integrations/runners'];

/**
 * The pages a person limited to some projects does not open, as chat shows
 * them nothing of other projects: the orchestrators and their board take
 * work from every project and may mention any of them.
 */
const WHOLE_PAGES = ['/orchestrator'];

/**
 * Whether a path is one of some pages or under one.
 *
 * @param {string[]} pages - The pages
 * @param {string} path - The path
 * @returns {boolean} True when it is
 */
const under = (pages, path) =>
  pages.some(page => path === page || path.startsWith(`${page}/`));

/** What the signed-in caller may do, from `GET /auth/state`. */
export const rights = computed(() => authState.value?.user?.rights ?? NONE);

/**
 * Whether the signed-in caller may do everything: an owner's passkey, or the
 * CLI.
 *
 * @returns {boolean} True for an admin
 */
export const isAdmin = () => rights.value.admin;

/**
 * Whether a request that waits for a person waits for the signed-in caller:
 * who manages every project, but never the one who wrote it. What a program of theirs asked
 * with a token is still theirs to answer.
 *
 * @param {{ personId?: string | null, source?: string }} request - The request
 * @returns {boolean} True when they may owe the reply
 */
export const owesReply = ({ personId, source = 'web' }) =>
  mayEverywhere('manage') &&
  (!personId ||
    personId !== authState.value?.user?.person?.id ||
    !['chat', 'web'].includes(source));

/**
 * Whether the signed-in caller reads only some projects: the dashboard shows
 * it their jobs, approvals and usage, and its own requests.
 *
 * @param {Rights} [current] - The rights to check, the caller's by default
 * @returns {boolean} True when its person's permissions name projects
 */
export const isProjectLimited = (current = rights.value) =>
  !current.admin && current.projects !== null;

/**
 * Whether the signed-in caller is in no group, and so may not even read.
 *
 * @param {Rights} [current] - The rights to check, the caller's by default
 * @returns {boolean} True when they are
 */
export const isInNoGroup = (current = rights.value) =>
  !current.admin && current.groups?.length === 0;

/**
 * Whether a project is among those a caller's actions, or those of one of
 * their groups, are limited to.
 *
 * @param {Pick<Rights, 'projects'>} current - The rights, or the group
 * @param {{ id?: string | null, name?: string | null }} project - The project
 * @returns {boolean} True when it is, or when they are not limited
 */
export const inProjects = (current, project) =>
  current.projects === null ||
  current.projects.some(item => item === project.id || item === project.name);

/**
 * Whether the signed-in caller may do something: one of their groups gives one
 * of the permissions, in the project when one is named.
 *
 * @param {Right | Right[]} right - What it needs, any of them
 * @param {{ id?: string | null, name?: string | null }} [project] - Where;
 * `EVERY_PROJECT` for what belongs to none, nothing for anywhere
 * @param {Rights} [current] - The rights to check, the caller's by default
 * @returns {boolean} True when they may
 */
export const may = (right, project, current = rights.value) => {
  if (current.admin) {
    return true;
  }

  const wanted = [right].flat();
  // Added up, the groups would claim every action in every project.
  const groups = current.groups ?? [
    { permissions: current.actions, projects: current.projects },
  ];

  return groups.some(
    group =>
      wanted.some(item => group.permissions.includes(item)) &&
      (!project || inProjects(group, project))
  );
};

/**
 * Whether the signed-in caller may do something on every project, and so for
 * what belongs to none.
 *
 * @param {Right} right - What it needs
 * @param {Rights} [current] - The rights to check, the caller's by default
 * @returns {boolean} True when a group held everywhere gives it
 */
export const mayEverywhere = (right, current = rights.value) =>
  may(right, EVERY_PROJECT, current);

/**
 * Why a page is closed to the signed-in caller: `owner` for an owner's page,
 * `manage` or `operate` for one of who does that on every project, `projects`
 * for one that covers every project when the caller reads only some, null
 * when it is open.
 *
 * @param {string} path - The page's path, such as `/settings/dashboard`
 * @param {Rights} [current] - The rights to check, the caller's by default
 * @returns {'owner' | 'manage' | 'operate' | 'projects' | null} The reason,
 * or null
 */
export const pageRefusal = (path, current = rights.value) => {
  if (current.admin) {
    return null;
  }

  if (path === '/integrations' || under(OPERATOR_PAGES, path)) {
    return mayEverywhere('operate', current) ? null : 'operate';
  }

  if (under(MANAGER_PAGES, path)) {
    return mayEverywhere('manage', current) ? null : 'manage';
  }

  if (under(ADMIN_PAGES, path)) {
    return 'owner';
  }

  return isProjectLimited(current) && under(WHOLE_PAGES, path)
    ? 'projects'
    : null;
};

/**
 * Whether a page is open to the signed-in caller.
 *
 * @param {string} path - The page's path, such as `/settings/dashboard`
 * @param {Rights} [current] - The rights to check, the caller's by default
 * @returns {boolean} False when `pageRefusal` gives a reason
 */
export const pageAllowed = (path, current = rights.value) =>
  pageRefusal(path, current) === null;

/**
 * Why the signed-in caller may not do something, or null when they may: the
 * tooltip of a disabled control.
 *
 * @param {Right | Right[]} right - What it needs, any of them
 * @param {{ id?: string | null, name?: string | null }} [project] - The
 * project it changes, when the person's permissions may leave it out
 * @param {Rights} [current] - The rights to check, the caller's by default
 * @returns {string | null} The reason, or null
 */
export const deniedReason = (right, project, current = rights.value) => {
  if (!may(right, undefined, current)) {
    const [first = 'admin'] = [right].flat();

    return DENIED[first];
  }

  if (project && !may(right, project, current)) {
    return `Your permissions don’t cover ${project.name ?? project.id ?? 'this project'}. An owner can change them on the People page.`;
  }

  return null;
};

/** The built-in groups whose approval stops short of the server. */
const PROJECT_APPROVERS = new Set(['admin', 'developer']);

/**
 * Whether the signed-in caller may give or take a group in a place, as the
 * server decides it (`mayGrant` in `src/services/members.mjs`).
 *
 * @param {{ id: string, permissions: string[] }} group - The group
 * @param {{ id?: string | null, name?: string | null } | null} project - Where,
 * null for every project
 * @param {Rights} [current] - The rights to check, the caller's by default
 * @returns {boolean} True when they may
 */
export const mayGrant = (
  { id, permissions },
  project,
  current = rights.value
) => {
  const at = project ?? EVERY_PROJECT;
  const forOwners = id === 'owner' || id === 'admin';
  const forServer =
    !project && permissions.includes('approve') && !PROJECT_APPROVERS.has(id);

  return (
    current.admin ||
    (may('manage', at, current) &&
      (!forOwners || (Boolean(project) && may('own', at, current))) &&
      permissions.every(item =>
        may(/** @type {Right} */ (item), at, current)
      ) &&
      !forServer)
  );
};

/**
 * Which settings somebody who is no owner may change, as the schema says.
 *
 * @param {{ open: string[], owners: string[] } | undefined} managers - What the
 * schema says
 * @returns {((path: string) => boolean) | null} Whether one is theirs, null
 * when the server does not say
 */
export const managerAccess = managers => {
  if (!managers) {
    return null;
  }

  return path => {
    const parts = path.split('.');
    /**
     * @param {string} prefix - A dotted path, `*` for any name
     * @returns {boolean} Whether the setting is it or under it
     */
    const covers = prefix =>
      prefix
        .split('.')
        .every((name, index) =>
          name === '*' ? index < parts.length : name === parts[index]
        );

    return managers.open.some(covers) && !managers.owners.some(covers);
  };
};

/**
 * Only an owner with a pending first run can enter setup.
 * @returns {boolean} Whether the viewer is an administrator and setup is still incomplete.
 */
export const wizardOpen = () =>
  isAdmin() && authState.value?.wizard?.completedAt === null;
