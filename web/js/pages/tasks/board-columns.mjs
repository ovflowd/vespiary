/** A board somebody made, as columns. */

import { useRef, useState } from 'preact/hooks';

import { ErrorNotice } from '../../components/ui/error-notice.mjs';
import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { setQuery } from '../../lib/router.mjs';
import { useResource } from '../../lib/use-resource.mjs';
import { boardView } from './board-data.mjs';
import { Column, TaskCard } from './board.mjs';
import { useCardMoves } from './card-moves.mjs';
import { BOARD_LIMIT, COLUMN_STEP, TASK_EVENTS } from './states.mjs';

/** @import { Markup } from '../../types.d.ts' */
/** @import { TaskFilters } from './use-tasks.mjs' */

/**
 * The cards of one column: the first came with the board, more are read when
 * asked for.
 *
 * @param {{ board: any, column: any, filters: TaskFilters, first: any[] }} props
 * - The board, the column, the project and search, and the first cards
 * @returns {{ tasks: any[], limit: number, error: Error | null, more: () => void, reload: () => Promise<void> }}
 * The cards, how many were asked for, and how to ask for more
 */
const useColumn = ({ board, column, filters, first }) => {
  const [limit, setLimit] = useState(COLUMN_STEP);
  const sort = boardView(board).sort;
  const params = new URLSearchParams({
    ...(filters.project && { project: filters.project }),
    ...(filters.q && { q: filters.q }),
    // Cards as on the board, without the texts a table page carries.
    view: 'board',
    column: column.id,
    sort,
    limit: String(limit),
  }).toString();
  const extra = limit > COLUMN_STEP;
  const resource = useResource(
    signal =>
      extra
        ? api.get(`/tasks/boards/${board.id}/tasks?${params}`, { signal })
        : Promise.resolve(null),
    [extra, board.revision, params],
    { events: TASK_EVENTS }
  );
  // Kept while a longer list loads, or the column would shrink.
  const last = useRef(first);
  last.current = extra ? (resource.data?.tasks ?? last.current) : first;
  /**
   * Asks for the next cards of the column.
   *
   * @returns {void}
   */
  const more = () => setLimit(Math.min(limit + COLUMN_STEP, BOARD_LIMIT));

  return {
    tasks: last.current,
    limit,
    error: resource.error,
    more,
    reload: resource.reload,
  };
};

/**
 * @param {any} column - A column
 * @param {any} task - A card in it
 * @returns {boolean} Whether the column says the card's state already
 */
const saidBy = ({ states }, { state }) =>
  state === 'todo' || (states.length === 1 && states[0] === state);

/**
 * @param {any} column - A column
 * @returns {boolean} Whether it holds finished work alone, which stays folded
 * away until asked for
 */
const isClosed = ({ states }) =>
  states.length > 0 &&
  states.every((/** @type {string} */ state) =>
    ['done', 'left-out'].includes(state)
  );

/**
 * @typedef {object} CardsOfBoard
 * @property {any[]} projects - The projects
 * @property {(task: any) => void} onOpen - Opens a task
 * @property {(task: any) => void} onJobs - Lists the jobs of a task
 * @property {() => unknown} reload - Reads the board again
 * @property {((task: any) => unknown) | undefined} take - Takes a task off a
 * board filled by hand
 */

/**
 * How to see the rest of a column: a few more at a time, then in the table.
 *
 * @param {{ column: any, shown: ReturnType<typeof useColumn> }} props - The
 * column and the cards it shows
 * @returns {Markup} The button
 */
const MoreCards = ({ column, shown }) => {
  if (shown.limit < BOARD_LIMIT) {
    return html`<button type="button" class="small" onClick=${shown.more}>
      Show more
    </button>`;
  }

  return html`<button
    type="button"
    class="small"
    onClick=${() => setQuery({ view: 'table', column: column.id, page: null })}
  >
    See all ${column.total} in the table
  </button>`;
};

/**
 * @param {{ board: any, column: any, filters: TaskFilters, first: any[], cards: CardsOfBoard, moves: ReturnType<typeof useCardMoves> }}
 * props - The board, the column, the project and search, its first cards, what
 * they can do, and how they move
 * @returns {Markup} The column
 */
const BoardColumn = ({ board, column, filters, first, cards, moves }) => {
  const [open, setOpen] = useState(false);
  const closed = isClosed(column);
  const shown = useColumn({ board, column, filters, first });
  const total = column.total;
  /** @returns {Promise<unknown>} Once the board and this column are read */
  const reload = () => Promise.all([cards.reload(), shown.reload()]);
  const toggle =
    closed && total > 0
      ? html`<button
          type="button"
          class="link-button small"
          aria-expanded=${open}
          aria-label=${`${open ? 'Hide' : 'Show'} ${total} in ${column.name}`}
          onClick=${() => setOpen(!open)}
        >
          ${open ? 'Hide' : 'Show'}
        </button>`
      : undefined;
  const listed = !closed || open;

  return html`<${Column}
    label=${column.name}
    total=${total}
    class=${closed && !open ? 'folded' : undefined}
    toggle=${toggle}
    drop=${moves.column(column, reload)}
  >
    <${ErrorNotice} error=${shown.error} retry=${shown.reload} />
    ${
      listed &&
      total > 0 &&
      html`<ul>
        ${shown.tasks.map(
          task =>
            html`<${TaskCard}
              key=${task.id}
              task=${task}
              said=${saidBy(column, task)}
              move=${moves.card(task, column, shown.tasks, reload)}
              project=${cards.projects.find(item => item.id === task.projectId)}
              onOpen=${() => cards.onOpen(task)}
              onJobs=${() => cards.onJobs(task)}
              reload=${reload}
              take=${cards.take && (() => cards.take?.(task))}
            />`
        )}
      </ul>`
    }
    ${listed && total > shown.tasks.length && html`<${MoreCards} column=${column} shown=${shown} />`}
  <//>`;
};

/**
 * The columns of a board, side by side.
 *
 * @param {{ board: any, data: any, filters: TaskFilters, cards: CardsOfBoard }}
 * props - The board, its tasks, the project and search, and what cards can do
 * @returns {Markup} The columns
 */
export const BoardColumns = ({ board, data, filters, cards }) => {
  const moves = useCardMoves({
    columns: data.columns,
    projects: cards.projects,
    ordered: boardView(board).sort === 'order',
    boardId: board.id,
    place: board.editable,
  });

  return html`<div class="task-board made">
    ${data.columns.map(
      (/** @type {any} */ column) =>
        html`<${BoardColumn}
          key=${`${column.id} ${filters.project} ${filters.q}`}
          board=${board}
          column=${column}
          filters=${filters}
          first=${data.tasks.filter((/** @type {any} */ task) => task.columnId === column.id)}
          cards=${cards}
          moves=${moves}
        />`
    )}
  </div>`;
};
