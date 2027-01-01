import { approvesForServer, grantsOf, isGranted } from './groups.mjs';

/** @import { Principal } from './groups.mjs' */
/** @import { Permission } from '#services/types.d.ts' */

/**
 * @typedef {object} Box
 * @property {readonly Permission[]} [perms] - What it lends where it counts,
 * and what its person must hold one of; without any, a read anybody may tick
 * @property {boolean} [server] - Whether it lends the right to approve what
 * belongs to no project instead of a permission
 * @property {boolean} [everywhere] - Whether it counts only for somebody who
 * holds it in every project
 * @property {readonly string[]} [needs] - Boxes that must be on beside it
 * @property {readonly string[]} [heldOnBy] - Boxes any of which turns it on and
 * keeps it on
 */

/**
 * @typedef {object} Row
 * @property {'work' | 'records' | 'server' | 'careful'} group - Its column
 * @property {string} id - What its boxes are named after
 * @property {string} name - Its name
 * @property {string} help - What it opens
 * @property {Box} [read] - Its read switch
 * @property {Box} [write] - Its write switch
 */

/**
 * The only list of what a narrowed token can be given. The routes and MCP
 * tools each switch opens are in `tags.mjs`.
 *
 * @type {readonly Row[]}
 */
export const ROWS = Object.freeze([
  {
    group: 'work',
    id: 'jobs',
    name: 'Jobs',
    help: 'Write: answer, push, review, CI',
    read: {},
    write: { perms: ['steer'] },
  },
  {
    group: 'work',
    id: 'queue',
    name: 'Queue',
    help: 'Write: add, run again, cancel, reorder',
    read: {},
    write: { perms: ['queue'] },
  },
  {
    group: 'work',
    id: 'requests',
    name: 'Requests and tasks',
    help: 'Write: requests, comments, tasks',
    read: {},
    write: { perms: ['request'] },
  },
  {
    group: 'work',
    id: 'approvals',
    name: 'Approvals',
    help: 'Write: approve, deny',
    read: {},
    write: { perms: ['approve'] },
  },
  {
    group: 'work',
    id: 'landings',
    name: 'Landings',
    help: 'Approve them; needs Approvals and Jobs',
    write: { perms: ['land'], needs: ['approvals:write', 'jobs:write'] },
  },
  {
    group: 'work',
    id: 'merge',
    name: 'Merge queue',
    help: 'Jobs, Machines or Projects: Write changes it',
    read: {
      perms: ['steer', 'operate', 'manage'],
      heldOnBy: ['jobs:write', 'machines:write', 'projects:write'],
    },
  },
  {
    group: 'records',
    id: 'activity',
    name: 'Activity',
    help: 'Feeds and usage, only for rows that are on',
    read: {},
  },
  {
    group: 'records',
    id: 'memory',
    name: 'Memory',
    help: 'What agents remember',
    read: {},
  },
  {
    group: 'records',
    id: 'audit',
    name: 'Audit log',
    help: 'Who did what',
    read: { perms: ['manage'], everywhere: true },
  },
  {
    group: 'server',
    id: 'machines',
    name: 'Machines',
    help: 'Write: nodes, orchestrator, queue control',
    read: {},
    write: { perms: ['operate'] },
  },
  {
    group: 'server',
    id: 'runners',
    name: 'Runners',
    help: 'Write: start, stop, drain',
    read: { perms: ['operate'], everywhere: true },
    write: { perms: ['operate'], everywhere: true },
  },
  {
    group: 'server',
    id: 'projects',
    name: 'Projects',
    help: 'Write: create, change, clean up Git, merging',
    read: {},
    write: { perms: ['manage'] },
  },
  {
    group: 'server',
    id: 'settings',
    name: 'Settings',
    help: 'Write: server settings',
    read: {},
    write: { perms: ['manage'], everywhere: true },
  },
  {
    group: 'server',
    id: 'people',
    name: 'People',
    help: 'Who they are and their roles',
    read: {},
  },
  {
    group: 'careful',
    id: 'cleanup',
    name: 'Clean-up and replies',
    help: 'Delete jobs, answer requests, message people',
    write: { perms: ['manage'] },
  },
  {
    group: 'careful',
    id: 'server-approvals',
    name: 'Server approvals',
    help: 'Upgrades, machine files',
    write: { server: true, everywhere: true, needs: ['approvals:write'] },
  },
  {
    group: 'careful',
    id: 'delete',
    name: 'Delete projects',
    help: 'Cannot be undone',
    write: { perms: ['own'] },
  },
]);

const MODES = /** @type {const} */ (['read', 'write']);

/** @type {ReadonlyMap<string, Box & { row: string, mode: 'read' | 'write', name: string }>} */
export const BOXES = new Map(
  ROWS.flatMap(row =>
    MODES.flatMap(mode => {
      const box = row[mode];

      return box
        ? [
            /** @type {const} */ ([
              `${row.id}:${mode}`,
              { ...box, row: row.id, mode, name: row.name },
            ]),
          ]
        : [];
    })
  )
);

/** Every box, in the order of the rows. */
export const BOX_IDS = Object.freeze([...BOXES.keys()]);

/**
 * @param {unknown} id - A name
 * @returns {boolean} Whether it names a box
 */
export const isBox = id => typeof id === 'string' && BOXES.has(id);

/** @returns {string[]} The reads a new token starts with: those anybody holds */
export const defaultBoxes = () =>
  BOX_IDS.filter(id => {
    const box = BOXES.get(id);

    return box?.mode === 'read' && !box.perms;
  });

/**
 * @param {Principal} person - The person
 * @param {string} id - A box
 * @returns {boolean} Whether they may give it to a token of theirs
 */
export const holdsBox = (person, id) => {
  const box = BOXES.get(id);

  if (!box) {
    return false;
  }

  if (box.server) {
    return grantsOf(person).some(approvesForServer);
  }

  return (
    !box.perms || box.perms.some(permission => isGranted(person, permission))
  );
};

/**
 * @param {Principal} person - The person
 * @returns {string[]} The boxes they hold
 */
export const heldBoxes = person => BOX_IDS.filter(id => holdsBox(person, id));

/**
 * Turns on what comes with other switches: a row's read with its write, and
 * what a write holds on, as the merge queue's read.
 *
 * @param {readonly string[]} boxes - The boxes asked for
 * @returns {string[]} Them and those, each once, in the order of the rows
 */
export const closeOver = boxes => {
  const on = new Set(boxes);

  for (const id of boxes) {
    const read = `${BOXES.get(id)?.row}:read`;

    if (BOXES.has(read)) {
      on.add(read);
    }
  }

  for (const [id, { heldOnBy }] of BOXES) {
    if (heldOnBy?.some(writer => on.has(writer))) {
      on.add(id);
    }
  }

  return BOX_IDS.filter(id => on.has(id));
};

/**
 * @param {readonly string[]} boxes - The boxes of a token
 * @returns {{ box: string, needs: string[] }[]} Those that miss another one
 */
export const unmetNeeds = boxes =>
  boxes.flatMap(box => {
    const needs = (BOXES.get(box)?.needs ?? []).filter(
      need => !boxes.includes(need)
    );

    return needs.length > 0 ? [{ box, needs }] : [];
  });

/**
 * @param {readonly string[]} boxes - The boxes that count somewhere
 * @returns {{ permissions: Permission[], server: boolean }} What they lend
 */
export const lend = boxes => ({
  permissions: [
    ...new Set(boxes.flatMap(id => [...(BOXES.get(id)?.perms ?? [])])),
  ],
  server: boxes.some(id => BOXES.get(id)?.server),
});

/**
 * What each permission of a token's list shows as.
 *
 * @type {Readonly<Record<string, readonly string[]>>}
 */
const SHOWN_AS = Object.freeze({
  request: ['requests:write'],
  queue: ['queue:write'],
  approve: ['approvals:write', 'server-approvals:write'],
  steer: ['jobs:write', 'merge:read'],
  operate: ['machines:write', 'runners:read', 'runners:write', 'merge:read'],
  manage: [
    'projects:write',
    'settings:write',
    'audit:read',
    'cleanup:write',
    'merge:read',
  ],
  own: ['delete:write'],
});

/**
 * The boxes a token with a list of permissions shows, and gets if it is saved
 * unchanged. Never more than its list reaches: landings show only with both
 * rights a narrowed token needs for them.
 *
 * @param {Principal} person - Whose token it is
 * @param {readonly string[]} permissions - Its list, not the owner's
 * @returns {string[]} The boxes
 */
export const boxesShownFor = (person, permissions) => {
  const wanted = new Set([
    ...defaultBoxes(),
    ...permissions.flatMap(action => [
      ...(Object.hasOwn(SHOWN_AS, action) ? (SHOWN_AS[action] ?? []) : []),
    ]),
    ...(permissions.includes('approve') && permissions.includes('steer')
      ? ['landings:write']
      : []),
  ]);
  const held = BOX_IDS.filter(id => wanted.has(id) && holdsBox(person, id));
  const unmet = new Set(unmetNeeds(held).map(({ box }) => box));

  return held.filter(id => !unmet.has(id));
};

/**
 * @param {readonly string[]} boxes - Some boxes
 * @returns {string} Them in words, such as `Jobs: Write, Audit log: Read`
 */
export const boxWords = boxes =>
  boxes
    .map(id => {
      const box = BOXES.get(id);

      return box
        ? `${box.name}: ${box.mode === 'read' ? 'Read' : 'Write'}`
        : id;
    })
    .join(', ');
