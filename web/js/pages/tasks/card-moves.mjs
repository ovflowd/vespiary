/** Moving a card: by dragging, with the arrow keys, or from its menu. */

import { useRef } from 'preact/hooks';

import { Icon } from '../../components/icons.mjs';
import { RowAction } from '../../components/row-actions.mjs';
import { Toggletip } from '../../components/tooltip.mjs';
import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { toast, toastError } from '../../lib/toast.mjs';
import { updateStage } from './planned-actions.mjs';
import { startShown } from './start.mjs';
import { taskRights } from './task-rights.mjs';

/** @import { Markup } from '../../types.d.ts' */

/** @typedef {{ id: string, name: string, states: string[] }} Column */
/** @typedef {'done' | 'start' | 'place'} Kind */
/** @typedef {{ task: any, from: string, peers: any[] }} Held */
/** @typedef {{ column: Column, kind: Kind, steer:boolean, confirmDone:boolean }} Target */

/**
 * @param {any} task - A card
 * @returns {boolean} Whether a person may move it: work moves what was started
 */
const unstarted = ({ stage, state }) => stage === 'open' && state === 'todo';

/**
 * @param {Column} column - Where a card is moved to
 * @param {{ place: boolean, finish: boolean, start: boolean }} can - What the
 * viewer may do with it
 * @returns {Kind[]} What can put the task there, in drag and arrow priority
 */
const kindsOf = ({ states }, can) =>
  /** @type {const} */ ([
    // Starting queues the task, where it may wait for an executor.
    can.start && states.includes('queued') && 'start',
    can.finish && states.includes('done') && 'done',
    can.place && states.length === 0 && 'place',
  ]).filter(kind => kind !== false);

/**
 * @param {any} task - A card nobody started
 * @param {Target} target - The column and what moving there does
 * @param {string | undefined} boardId - The board somebody made
 * @param {() => unknown} reload - Refresh after undo
 * @returns {Promise<boolean>} Whether anything changed
 */
const carryOut = async (
  task,
  { column, kind, steer, confirmDone },
  boardId,
  reload
) => {
  if (kind === 'done') {
    const changed = await updateStage(task, 'done', reload, {
      steer,
      confirmDone,
    });
    return changed;
  }

  if (kind === 'start') {
    const started = await startShown(task.id);

    if (started) {
      toast('Started.', 'ok');
    }

    return started;
  }

  await api.post(`/tasks/boards/${boardId}/tasks/${task.id}/move`, {
    column: column.id,
  });

  return true;
};

/**
 * @param {any} task - A card nobody started
 * @param {{ before?: string, after?: string }} beside - The card it goes next
 * to, of the same project
 * @returns {Promise<boolean>} True once it is there
 */
const reorder = async (task, beside) => {
  await api.post(`/tasks/planned/${task.id}/move`, beside);

  return true;
};

/**
 * The card moves in the page, which takes the focus off what moved it.
 *
 * @param {string} id - The moved task
 * @returns {void}
 */
const focusCard = id => {
  requestAnimationFrame(() => {
    const card = document.querySelector(`[data-card="${CSS.escape(id)}"]`);
    const control =
      card?.querySelector('.task-grip') ??
      card?.querySelector('.task-card-title, .task-name');
    /** @type {HTMLElement | null | undefined} */ (control)?.focus();
  });
};

/**
 * @param {DragEvent} event - A drag over or off an element
 * @param {string} name - The mark on it
 * @param {string | null} value - What it says, or null to take it off
 * @returns {void}
 */
const mark = (event, name, value) => {
  const element = /** @type {HTMLElement} */ (event.currentTarget);

  if (value === null) {
    element.removeAttribute(name);
  } else {
    element.setAttribute(name, value);
  }
};

/**
 * @param {DragEvent} event - The pointer leaving an element or one inside it
 * @param {string} name - The mark to take off once it left
 * @returns {void}
 */
const unmarkOnLeave = (event, name) => {
  const element = /** @type {Node} */ (event.currentTarget);

  if (!element.contains(/** @type {Node | null} */ (event.relatedTarget))) {
    mark(event, name, null);
  }
};

/**
 * @param {Held} held - The card being moved
 * @param {number} step - One up or down
 * @returns {{ before?: string, after?: string } | null} Where that takes it
 */
const besideNext = ({ task, peers }, step) => {
  const next = peers[peers.findIndex(peer => peer.id === task.id) + step];

  if (!next) {
    return null;
  }

  return step < 0 ? { before: next.id } : { after: next.id };
};

/**
 * @typedef {object} Moving
 * @property {(held: Held) => Target[]} targets - The columns a card can go to
 * @property {(task: any, change: () => Promise<boolean>, reload: () => unknown) => Promise<void>} run
 * - Makes one move at a time and reads the board again
 */

/**
 * @param {KeyboardEvent} event - A key on a card's handle
 * @param {Held} held - The card
 * @param {{ columns: Column[], moving: Moving, boardId?: string, reload: () => unknown }}
 * context - The columns, how to move, the board and how to read it again
 * @returns {void}
 */
const onArrow = (event, held, { columns, moving, boardId, reload }) => {
  const vertical = { ArrowUp: -1, ArrowDown: 1 }[event.key] ?? 0;
  const sideways = { ArrowLeft: -1, ArrowRight: 1 }[event.key] ?? 0;
  const button = /** @type {Element} */ (event.currentTarget);

  // In its open menu the arrows go along the entries.
  if (
    (!vertical && !sideways) ||
    button.getAttribute('aria-expanded') === 'true'
  ) {
    return;
  }

  event.preventDefault();

  if (event.repeat) {
    return;
  }

  if (vertical) {
    const beside = besideNext(held, vertical);

    if (beside) {
      void moving.run(held.task, () => reorder(held.task, beside), reload);
    }

    return;
  }

  const order = columns.map(column => column.id);
  const at = order.indexOf(held.from);
  const side = moving
    .targets(held)
    .filter(item => (order.indexOf(item.column.id) - at) * sideways > 0);
  const nearest = sideways > 0 ? side[0] : side.at(-1);
  const target = side.find(item => item.column === nearest?.column);

  if (target) {
    void moving.run(
      held.task,
      () => carryOut(held.task, target, boardId, reload),
      reload
    );
  }
};

/** How each kind of move is drawn in the menu. */
const ICONS = { done: 'check', start: 'play', place: 'transfer' };

/**
 * @param {Target} target - A permitted move
 * @returns {string} What it does, including where the job is first queued
 */
const moveWords = ({ column: { name, states }, kind }) => {
  if (
    kind === 'start' &&
    (!states.includes('running') || states.includes('done'))
  ) {
    return `Start (queue in ${name})`;
  }

  if (kind === 'done' && states.includes('queued')) {
    return `Mark as done (move to ${name})`;
  }

  return `Move to ${name}`;
};

/**
 * @param {Held} held - The card
 * @param {{ moving: Moving, boardId?: string, reload: () => unknown }}
 * context - How to move, the board and how to read it again
 * @returns {Markup[]} The entries of its "Move to" menu
 */
const menuEntries = (held, { moving, boardId, reload }) => {
  const task = held.task;
  /**
   * @param {Target} target - A column the card can go to
   * @returns {Markup} Its entry
   */
  const toColumn = target => {
    const words = moveWords(target);
    return html`<${RowAction}
      key=${`${target.column.id}:${target.kind}`}
      label=${words}
      title=${words}
      icon=${ICONS[target.kind]}
      opensDialog=${target.kind === 'start' || target.confirmDone}
      onClick=${() => moving.run(task, () => carryOut(task, target, boardId, reload), reload)}
    />`;
  };
  const steps = /** @type {const} */ ([
    ['Move up', 'up', besideNext(held, -1)],
    ['Move down', 'down', besideNext(held, 1)],
  ]).flatMap(([words, icon, beside]) =>
    beside
      ? [
          html`<${RowAction}
            key=${words}
            label=${words}
            title=${words}
            icon=${icon}
            onClick=${() => moving.run(task, () => reorder(task, beside), reload)}
          />`,
        ]
      : []
  );

  return [...moving.targets(held).map(toColumn), ...steps];
};

/**
 * One handle for all three ways: it is dragged, it takes the arrow keys, and
 * pressed or tapped it lists where the card can go.
 *
 * @param {{ task: any, entries: Markup[], onDragStart: (event: DragEvent) => void, onDragEnd: () => void, onKeyDown: (event: KeyboardEvent) => void }}
 * props - The card, its menu, and what a drag and a key do
 * @returns {Markup} The handle and its menu
 */
const Grip = ({ task, entries, onDragStart, onDragEnd, onKeyDown }) =>
  html`<${Toggletip}
    label=${`Move ${task.title}`}
    icon=${html`<span class="task-grip-drag"><${Icon} name="grip" /></span>
      <span class="task-grip-touch"><${Icon} name="transfer" /></span>`}
    tooltip="Drag, press the arrow keys, or choose where it goes"
    triggerClass="small icon ghost task-grip"
    triggerProps=${{ draggable: 'true', onDragStart, onDragEnd, onKeyDown }}
    closeOnSelect
    alignEnd
    >${entries}<//
  >`;

/**
 * @param {Held} held - The card whose handle is dragged
 * @param {{ current: Held | null }} dragged - Where the drag is noted
 * @returns {{ onDragStart: (event: DragEvent) => void, onDragEnd: () => void }}
 * The handle's drag, which shows the whole card
 */
const dragOf = (held, dragged) => ({
  /** @param {DragEvent} event - The handle being dragged */
  onDragStart: event => {
    const card = /** @type {Element} */ (event.currentTarget).closest(
      '[data-card]'
    );
    dragged.current = held;
    event.dataTransfer?.setData('text/plain', held.task.id);

    if (card) {
      const { left, top } = card.getBoundingClientRect();
      event.dataTransfer?.setDragImage(
        card,
        event.clientX - left,
        event.clientY - top
      );
    }
  },
  /** Forgets a drag that ended anywhere. */
  onDragEnd: () => {
    dragged.current = null;
  },
});

/**
 * @param {Column} column - A column
 * @param {{ current: Held | null }} dragged - The card being dragged
 * @param {{ moving: Moving, boardId?: string, reload: () => unknown }}
 * context - How to move, the board and how to read it again
 * @returns {Record<string, (event: DragEvent) => void>} What makes the column
 * take a card
 */
const dropOnColumn = (column, dragged, { moving, boardId, reload }) => {
  /** @returns {Target | undefined} What a drop here would do */
  const target = () =>
    dragged.current
      ? moving
          .targets(dragged.current)
          .find(item => item.column.id === column.id)
      : undefined;

  return {
    /** @param {DragEvent} event - A card over the column */
    onDragOver: event => {
      if (target()) {
        event.preventDefault();
        mark(event, 'data-over', 'true');
      }
    },
    /** @param {DragEvent} event - The card leaving */
    onDragLeave: event => {
      unmarkOnLeave(event, 'data-over');
    },
    /** @param {DragEvent} event - The card dropped on the column */
    onDrop: event => {
      const found = target();
      const held = dragged.current;
      mark(event, 'data-over', null);

      if (!found || !held) {
        return;
      }

      event.preventDefault();
      dragged.current = null;
      void moving.run(
        held.task,
        () => carryOut(held.task, found, boardId, reload),
        reload
      );
    },
  };
};

/**
 * @param {any} task - A card under the pointer
 * @param {{ current: Held | null }} dragged - The card being dragged
 * @param {{ moving: Moving, reload: () => unknown }} context - How to move and
 * read the board again
 * @returns {Record<string, (event: DragEvent) => void>} What makes the card
 * take one of its column and project before or after it
 */
const dropOnCard = (task, dragged, { moving, reload }) => {
  /** @returns {{ before?: string, after?: string } | null} Where a drop goes */
  const beside = () => {
    const held = dragged.current;

    if (!held || held.task.id === task.id) {
      return null;
    }

    const ids = held.peers.map(peer => peer.id);
    const to = ids.indexOf(task.id);

    if (to === -1) {
      return null;
    }

    return to < ids.indexOf(held.task.id)
      ? { before: task.id }
      : { after: task.id };
  };

  return {
    /** @param {DragEvent} event - A card over this one */
    onDragOver: event => {
      const where = beside();

      if (where) {
        event.preventDefault();
        event.stopPropagation();
        mark(event, 'data-drop', where.before ? 'before' : 'after');
      }
    },
    /** @param {DragEvent} event - The card leaving */
    onDragLeave: event => {
      unmarkOnLeave(event, 'data-drop');
    },
    /** @param {DragEvent} event - The card dropped on this one */
    onDrop: event => {
      const where = beside();
      const held = dragged.current;
      mark(event, 'data-drop', null);

      if (!where || !held) {
        return;
      }

      event.preventDefault();
      event.stopPropagation();
      dragged.current = null;
      void moving.run(held.task, () => reorder(held.task, where), reload);
    },
  };
};

/**
 * @param {{ columns: Column[], projects: any[], table: boolean, place: boolean }} board - Its
 * columns, the projects, and whether the viewer may place its cards
 * @param {{ current: boolean }} busy - Whether a move is under way
 * @returns {Moving} Where cards can go, and how one is moved
 */
const movingOf = ({ columns, projects, table, place }, busy) => ({
  /**
   * @param {Held} held - A card
   * @returns {Target[]} The columns it can go to
   */
  targets: ({ task, from }) => {
    const project = projects.find(item => item.id === task.projectId);
    const rights = taskRights(task, project);
    const can = {
      place,
      finish: rights.finish,
      start: rights.start && task.startable && !task.personId,
    };

    return columns
      .filter(column => column.id !== from)
      .flatMap(column =>
        kindsOf(column, can).map(kind => ({
          column,
          kind,
          steer: rights.steer,
          confirmDone:
            kind === 'done' && (table || column.states.includes('queued')),
        }))
      );
  },
  /**
   * @param {any} task - The card to move
   * @param {() => Promise<boolean>} change - The move, false when declined
   * @param {() => unknown} reload - Reads the board again
   * @returns {Promise<void>} Once done, or once its error is shown
   */
  run: async (task, change, reload) => {
    // A second key or drop must not ask twice.
    if (busy.current) {
      return;
    }

    busy.current = true;

    try {
      const changed = await change();

      if (changed) {
        await reload();
        focusCard(task.id);
      }
    } catch (error) {
      toastError(/** @type {Error} */ (error));
      await reload();
    } finally {
      busy.current = false;
    }
  },
});

/**
 * @param {any} task - A card
 * @param {any[]} shown - The cards of its column
 * @param {any} [project] - Its project
 * @returns {any[]} Those it can change places with: not started, of the same
 * project
 */
const peersOf = (task, shown, project) =>
  taskRights(task, project).steer
    ? shown.filter(
        other => unstarted(other) && other.projectId === task.projectId
      )
    : [];

/**
 * @param {Held} held - A card nobody started
 * @param {{ current: Held | null }} dragged - Where a drag is noted
 * @param {{ columns: Column[], moving: Moving, boardId?: string, reload: () => unknown }}
 * context - The columns, how to move, the board and how to read it again
 * @returns {{ grip: Markup | null, drop: Record<string, (event: DragEvent) => void> }}
 * Its handle, if it can go anywhere, and what it takes
 */
const handleOf = (held, dragged, context) => {
  const entries = menuEntries(held, context);

  return {
    grip:
      entries.length === 0
        ? null
        : html`<${Grip}
            task=${held.task}
            entries=${entries}
            ...${dragOf(held, dragged)}
            onKeyDown=${(/** @type {KeyboardEvent} */ event) => onArrow(event, held, context)}
          />`,
    drop: dropOnCard(held.task, dragged, context),
  };
};

/**
 * How the cards of one board move. A card somebody started, or that needs them,
 * gets no handle.
 *
 * @param {{ columns: Column[], projects: any[], table: boolean, ordered: boolean, boardId?: string, place?: boolean }}
 * board - Its columns, the projects, whether its cards show in project order,
 * and for a board somebody made its id and whether the viewer may place cards
 * @returns {{ column: (column: Column, reload: () => unknown) => Record<string, (event: DragEvent) => void>, card: (task: any, column: Column, shown: any[], reload: () => unknown) => ReturnType<typeof handleOf> }}
 * What a column takes, and the handle of a card with what it takes
 */
export const useCardMoves = ({
  columns,
  projects,
  table,
  ordered,
  boardId,
  place = false,
}) => {
  const dragged = useRef(/** @type {Held | null} */ (null));
  const busy = useRef(false);
  const moving = movingOf({ columns, projects, table, place }, busy);

  return {
    /**
     * @param {Column} column - A column
     * @param {() => unknown} reload - Reads the board again
     * @returns {Record<string, (event: DragEvent) => void>} What it takes
     */
    column: (column, reload) =>
      dropOnColumn(column, dragged, { moving, boardId, reload }),
    /**
     * @param {any} task - A card
     * @param {Column} column - Its column
     * @param {any[]} shown - The cards that column shows
     * @param {() => unknown} reload - Reads the board again
     * @returns {ReturnType<typeof handleOf>} Its handle and what it takes
     */
    card: (task, column, shown, reload) => {
      if (!unstarted(task)) {
        return { grip: null, drop: {} };
      }

      const project = projects.find(item => item.id === task.projectId);
      const peers = ordered ? peersOf(task, shown, project) : [];
      const held = { task, from: column.id, peers };
      const context = { columns, moving, boardId, reload };

      return handleOf(held, dragged, context);
    },
  };
};
