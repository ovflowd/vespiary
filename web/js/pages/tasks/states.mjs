/** How the states of a written task read, and the columns of the board. */

/** @import { Tone } from '../../types.d.ts' */

/** How each state reads. */
export const STATES = /** @type {Record<string, [string, Tone]>} */ ({
  todo: ['To do', 'neutral'],
  queued: ['Queued', 'info'],
  running: ['Running', 'info'],
  review: ['In review', 'info'],
  landing: ['Landing', 'info'],
  'needs-you': ['Needs you', 'warn'],
  done: ['Done', 'ok'],
  'left-out': ['Left out', 'neutral'],
});

/**
 * The states a start leads to by itself: a column holding one is where a card
 * can be moved to start it.
 */
export const STARTED_STATES = ['queued', 'running'];

/** The states of a task whose work is under way. */
export const WORK_STATES = [...STARTED_STATES, 'review', 'landing'];

/** The columns of the board, by the states of their tasks. */
export const BOARD = [
  { id: 'todo', label: 'To do', states: ['todo'] },
  {
    id: 'active',
    label: 'In progress',
    // `done` until the task is settled, which moves it to the last column.
    states: [...WORK_STATES, 'done'],
  },
  { id: 'needs-you', label: 'Needs you', states: ['needs-you'] },
];

/** The last column of the board, which stays folded away until asked for. */
export const DONE = { id: 'done', label: 'Done' };

/** The cards of one column the server gives at most. */
export const BOARD_LIMIT = 100;

/** The cards a column of a board somebody made shows, and adds at a time. */
export const COLUMN_STEP = 25;

/** The states a column of such a board can hold. */
export const HELD = [
  'queued',
  'running',
  'review',
  'landing',
  'needs-you',
  'done',
  'left-out',
];

/** What can change the written tasks or how far they are. */
export const TASK_EVENTS = [
  'changed.task',
  'changed.project',
  'job.*',
  'queue.*',
  'merge.updated',
];

/** What the table can be narrowed to. */
export const SHOWN = [
  { value: 'open', label: 'Open' },
  ...BOARD.map(({ id, label }) => ({ value: id, label })),
  { value: DONE.id, label: DONE.label },
  { value: 'left-out', label: 'Left out' },
];

export const SORTS = [
  { value: 'order', label: 'Project order' },
  { value: 'updated', label: 'Last changed' },
  { value: 'title', label: 'Title' },
];
