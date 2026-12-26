import { ClampedMarkdown } from '../../components/markdown.mjs';
import { SkeletonCard } from '../../components/skeleton.mjs';
import { Card } from '../../components/ui/card.mjs';
import { ErrorNotice } from '../../components/ui/error-notice.mjs';
import { Time } from '../../components/ui/time.mjs';
import { UserLink } from '../../components/user-link.mjs';
import { html } from '../../lib/html.mjs';
import { isAdmin } from '../../lib/rights.mjs';

/** @import { Markup, Resource } from '../../types.d.ts' */

/**
 * @typedef {object} BoardView
 * @property {string} text - The Markdown to show
 * @property {number | null} updatedAt - When it was written
 * @property {string | null} updatedBy - Who wrote it, for a board written
 * whole; an orchestrator's own section needs no name
 */

/**
 * What an orchestrator's tab shows of the board: its own section, or the
 * whole board when it was written whole (by a human, or before orchestrators
 * kept sections).
 *
 * @param {any} data - GET /board
 * @param {string} id - The orchestrator
 * @returns {BoardView} The text and when it was written
 */
export const boardOf = (data, id) => {
  /** @type {{ id: string, text: string, updatedAt: number | null }[]} */
  const sections = data.sections ?? [];
  if (sections.length === 0) {
    return {
      text: data.text ?? '',
      updatedAt: data.updatedAt ?? null,
      updatedBy: data.updatedBy ?? null,
    };
  }

  const own = sections.find(section => section.id === id);

  return {
    text: own?.text ?? '',
    updatedAt: own?.updatedAt ?? null,
    updatedBy: null,
  };
};

/**
 * When the board shown was written, and by whom when that is not the
 * orchestrator itself.
 *
 * @param {{ view: BoardView }} props - The board shown
 * @returns {Markup} The note, or nothing before the first write
 */
const Written = ({ view }) => {
  if (!view.updatedAt) {
    return null;
  }

  return html`<span class="muted small"
    >${view.updatedBy && html`By <${UserLink} actor=${view.updatedBy} /> · `}<${Time}
      at=${view.updatedAt}
  /></span>`;
};

/**
 * One orchestrator's part of the status board, as it published it.
 *
 * @param {{ id: string, board: Resource<any> }} props - The orchestrator,
 * and the page's GET /board, which every tab shares
 * @returns {Markup} The card
 */
export const BoardCard = ({ id, board }) => {
  const view = board.data ? boardOf(board.data, id) : null;
  /** @type {Markup} */
  let body = null;
  if (view?.text) {
    body = html`<${ClampedMarkdown}
      class="board-text"
      variant="full"
      lazy=${false}
      softBreaks=${false}
      body=${view.text}
      openRouteLinksInNewTab=${isAdmin()}
    />`;
  } else if (view) {
    body = html`<p class="muted">${id} has not published a status yet.</p>`;
  } else if (!board.error) {
    return html`<${SkeletonCard} label="Loading board" />`;
  }

  return html`<${Card}
    title="Board"
    actions=${view ? html`<${Written} view=${view} />` : null}
  >
    <${ErrorNotice} error=${board.error} retry=${board.reload} />
    ${body}
  <//>`;
};
