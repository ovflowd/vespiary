/** A board somebody made, as columns. */

import { useRef, useState } from 'preact/hooks';

import { ErrorNotice } from '../../components/ui/error-notice.mjs';
import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { useResource } from '../../lib/use-resource.mjs';
import { Column, TaskCard } from './board.mjs';
import { useCardMoves } from './card-moves.mjs';
import { ColumnMenu } from './column-menu.mjs';
import { TaskGroup } from './group.mjs';
import { PlannedTable } from './planned-table.mjs';
import { QuickAdd } from './quick-add.mjs';
import { BOARD_LIMIT, COLUMN_STEP, TASK_EVENTS } from './states.mjs';
import { taskSort } from './use-planned.mjs';

/** @import { Markup } from '../../types.d.ts' */
/** @import { TaskFilters } from './use-tasks.mjs' */

/** @param {any} board - Selected board
 * @returns {Record<string,string>} Active draft */
const previewParams = board =>
  board.filters?.preview ? { preview: board.filters.preview } : {};
/**
 * The cards of one column: the first came with the board, more are read when
 * asked for.
 *
 * @param {{ board: any, column: any, filters: TaskFilters, first: any[],named:(task:any)=>any, load?:boolean }} props
 * - The board, the column, the project and search, and the first cards
 * @returns {{ tasks: any[], offset:number, previous:()=>void, limit: number, error: Error | null, more: () => void, reload: () => Promise<void> }}
 * The cards, how many were asked for, and how to ask for more
 */
const useColumn = ({ board, column, filters, first, named, load = false }) => {
  const [limit, setLimit] = useState(COLUMN_STEP);
  const [start, setStart] = useState(0);
  const offset = start < column.total ? start : 0;
  const sort = board?.sort ?? taskSort();
  const params = new URLSearchParams({
    ...(filters.project && { project: filters.project }),
    ...(filters.q && { q: filters.q }),
    ...(board
      ? {
          column: column.id,
          ...previewParams(board),
          ...(offset ? { offset: String(offset) } : { view: 'board' }),
        }
      : {
          state: column.id,
          offset: String(offset),
          ...(filters.goal && { goal: filters.goal }),
        }),
    sort,
    limit: String(limit),
  }).toString();
  const extra = load || limit > COLUMN_STEP;
  const resource = useResource(
    signal => {
      if (!extra) {
        return Promise.resolve(null);
      }
      return board
        ? api.get(`/tasks/boards/${board.id}/tasks?${params}`, { signal })
        : api.get(`/tasks/planned?${params}`, { signal });
    },
    [extra, board?.revision, params],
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
  const more = () => {
    if (limit < BOARD_LIMIT) {
      setLimit(Math.min(limit + COLUMN_STEP, BOARD_LIMIT));
    } else {
      setStart(offset + BOARD_LIMIT);
    }
  };

  return {
    tasks: last.current.map(named),
    offset,
    /** @returns {void} The previous page */
    previous: () => setStart(offset - BOARD_LIMIT),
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
 * @property {(task:any)=>any} named - Adds goal information
 * @property {any[]} goals - Visible goals
 * @property {any[]} projects - Visible projects, including those in a filter preview
 * @property {any[]} destinations - Projects of the saved board for quick entry and moves
 * @property {(task: any) => void} onOpen - Opens a task
 * @property {(task: any) => void} onJobs - Lists the jobs of a task
 * @property {() => unknown} reload - Reads the board again
 * @property {((task: any) => unknown) | undefined} take - Takes a task off a
 * board filled by hand
 */

/**
 * @param {{ column: any, shown: ReturnType<typeof useColumn> }} props - A column and its current page
 * @returns {Markup} The controls for a long group
 */
const MoreCards = ({ column, shown }) =>
  html`${
    shown.offset > 0 &&
    html`<button type="button" class="small" onClick=${shown.previous}>
      Previous
    </button>`
  }
  ${column.total > shown.offset + shown.tasks.length && html`<button type="button" class="small" onClick=${shown.more}>${shown.limit < BOARD_LIMIT ? 'Show more' : 'Next'}</button>`}`;

/**
 * @param {{board:any,column:any,filters:TaskFilters,first:any[],cards:CardsOfBoard,moves:ReturnType<typeof useCardMoves>,ordered:boolean|'top'}} props - One group and its actions
 * @returns {Markup} The table, reading closed groups of All tasks only on demand
 */
const TableGroup = ({
  board,
  column,
  filters,
  first,
  cards,
  moves,
  ordered,
}) => {
  const folded = isClosed(column);
  const [open, setOpen] = useState(!folded);
  const shown = useColumn({
    board,
    column,
    filters,
    first,
    named: cards.named,
    load: !board && folded && open && column.total > 0,
  });
  /** @returns {Promise<unknown>} Refresh both counts and rows */
  const reload = () => Promise.all([cards.reload(), shown.reload()]);
  return html`<div class="board-group">
    <${ColumnMenu} board=${board} column=${column} /><${TaskGroup}
      label=${column.name}
      total=${column.total}
      folded=${folded}
      drop=${moves.column(column, reload)}
      onToggle=${setOpen}
    >
      <${ErrorNotice} error=${shown.error} retry=${shown.reload} />
      ${
        open &&
        column.total > 0 &&
        html`<${PlannedTable}
            ...${cards}
            hidden=${board?.hidden}
            planned=${{ data: { tasks: shown.tasks }, loading: !shown.tasks.length && !shown.error, reload }}
            ordered=${!folded && ordered}
            moveFor=${(/** @type {any} */ task) => moves.card(task, column, shown.tasks, reload)}
          />
          ${shown.tasks.length > 0 && html`<${MoreCards} column=${column} shown=${shown} />`}`
      }
      <${QuickAdd}
        ...${{ board, column, filters, projects: cards.destinations, goals: cards.goals, reload }}
      />
    <//>
  </div>`;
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
  const shown = useColumn({
    board,
    column,
    filters,
    first,
    named: cards.named,
  });
  /** @returns {Promise<unknown>} Once the board and this column are read */
  const reload = () => Promise.all([cards.reload(), shown.reload()]);
  const toggle =
    closed && column.total > 0
      ? html`<button
          type="button"
          class="link-button small"
          aria-expanded=${open}
          aria-label=${`${open ? 'Hide' : 'Show'} ${column.total} in ${column.name}`}
          onClick=${() => setOpen(!open)}
        >
          ${open ? 'Hide' : 'Show'}
        </button>`
      : undefined;
  const listed = !closed || open;

  return html`<${Column}
    label=${column.name}
    total=${column.total}
    class=${closed && !open ? 'folded' : undefined}
    toggle=${html`${toggle}<${ColumnMenu} board=${board} column=${column} />`}
    drop=${moves.column(column, reload)}
  >
    <${ErrorNotice} error=${shown.error} retry=${shown.reload} />
    ${
      listed &&
      column.total > 0 &&
      html`<ul>
        ${shown.tasks.map(
          task =>
            html`<${TaskCard}
              key=${task.id}
              task=${task}
              hidden=${board?.hidden}
              sort=${board?.sort}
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
    ${listed && html`<${MoreCards} column=${column} shown=${shown} />`}
    <${QuickAdd}
      ...${{ board, column, filters, projects: cards.destinations, goals: cards.goals, reload }}
    />
  <//>`;
};

/**
 * The columns of a board, side by side.
 *
 * @param {{ board: any, data: any, filters: TaskFilters, cards: CardsOfBoard, ordered:boolean|'top' }}
 * props - The board, its tasks, the project and search, and what cards can do
 * @returns {Markup} The columns
 */
export const BoardColumns = ({ board, data, filters, cards, ordered }) => {
  const table = !board || board.layout === 'table';
  const moves = useCardMoves({
    table,
    columns: data.columns,
    projects: cards.destinations,
    ordered: (board?.sort ?? taskSort()) === 'order',
    boardId: board?.id,
    place: board?.editable,
  });

  return html`<div
    class=${table ? 'stack' : 'task-board made'}
    role=${table ? undefined : 'region'}
    aria-label=${table ? undefined : board.name}
    tabindex=${table ? undefined : 0}
  >
    ${data.columns.map(
      (/** @type {any} */ column) =>
        !(
          !board?.editable &&
          column.total === 0 &&
          column.states.length === 1 &&
          column.states[0] === 'left-out'
        ) &&
        html`<${table ? TableGroup : BoardColumn}
          ordered=${ordered}
          key=${`${column.id} ${filters.project} ${filters.q} ${filters.goal} ${board?.sort ?? taskSort()} ${board?.filters?.preview ?? ''}`}
          board=${board}
          column=${column}
          filters=${filters}
          first=${data.tasks.filter((/** @type {any} */ task) => task.columnId === column.id)}
          cards=${cards}
          moves=${moves}
        />`
    )}
    <${ColumnMenu} board=${board} />
  </div>`;
};
