import { computed } from '@preact/signals';

import { authState } from './session.mjs';

/** @import { Right, Rights } from '../types.d.ts' */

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
  queue:
    'Your roles don’t let you change the queue. An owner can give you the queue permission on the People page.',
  approve:
    'Your roles don’t let you decide approvals. An owner can make you an approver on the People page.',
  request:
    'Your roles don’t let you post requests. An owner can give you the request permission on the People page.',
});

/**
 * The pages only an owner opens: each manages runners, updates, people,
 * credentials, settings or security, and nothing on them is day-to-day work.
 * Pages that moved keep their old paths here too.
 */
const ADMIN_PAGES = [
  '/runners',
  '/tunnel',
  '/updates',
  '/integrations',
  '/accounts',
  '/git',
  '/people',
  '/messaging',
  '/settings',
  '/security',
  '/setup',
];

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
 * an owner, but never the one who wrote it. What a program of theirs asked
 * with a token is still theirs to answer.
 *
 * @param {{ personId?: string | null, source?: string }} request - The request
 * @returns {boolean} True when they may owe the reply
 */
export const owesReply = ({ personId, source = 'web' }) =>
  isAdmin() &&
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
 * Why a page is closed to the signed-in caller: `owner` for an owner's page,
 * `projects` for one that covers every project when the caller reads only
 * some, null when it is open.
 *
 * @param {string} path - The page's path, such as `/settings/dashboard`
 * @param {Rights} [current] - The rights to check, the caller's by default
 * @returns {'owner' | 'projects' | null} The reason, or null
 */
export const pageRefusal = (path, current = rights.value) => {
  if (current.admin) {
    return null;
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
 * @returns {boolean} False for an owner's page and anyone else, and for a
 * page of every project and someone limited to some
 */
export const pageAllowed = (path, current = rights.value) =>
  pageRefusal(path, current) === null;

/**
 * Whether a project is among those a caller's actions, or those of one of
 * their groups, are limited to.
 *
 * @param {Pick<Rights, 'projects'>} current - The rights, or the group
 * @param {{ id?: string, name?: string }} project - The project
 * @returns {boolean} True when it is, or when they are not limited
 */
export const inProjects = (current, project) =>
  current.projects === null ||
  current.projects.some(item => item === project.id || item === project.name);

/**
 * Why the signed-in caller may not do something, or null when they may: the
 * tooltip of a disabled control.
 *
 * @param {Right} right - What it needs: `admin`, or a person action
 * @param {{ id?: string, name?: string }} [project] - The project it changes,
 * when the person's permissions may leave it out
 * @param {Rights} [current] - The rights to check, the caller's by default
 * @returns {string | null} The reason, or null
 */
export const deniedReason = (right, project, current = rights.value) => {
  if (current.admin) {
    return null;
  }

  if (right === 'admin' || !current.actions.includes(right)) {
    return DENIED[right];
  }

  // Added up, the groups would claim every action in every project.
  const groups = current.groups ?? [
    { permissions: current.actions, projects: current.projects },
  ];

  if (
    project &&
    !groups.some(
      group => group.permissions.includes(right) && inProjects(group, project)
    )
  ) {
    return `Your permissions don’t cover ${project.name ?? project.id ?? 'this project'}. An owner can change them on the People page.`;
  }

  return null;
};

/**
 * Only an owner with a pending first run can enter setup.
 * @returns {boolean} Whether the viewer is an administrator and setup is still incomplete.
 */
export const wizardOpen = () =>
  isAdmin() && authState.value?.wizard?.completedAt === null;
