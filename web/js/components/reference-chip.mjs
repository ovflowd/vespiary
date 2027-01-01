import { useEffect, useId, useRef, useState } from 'preact/hooks';

import { api } from '../lib/api.mjs';
import { REFERENCE_LOOKUPS } from '../lib/constants.mjs';
import { cutText } from '../lib/cut.mjs';
import { html } from '../lib/html.mjs';
import { limited } from '../lib/limited.mjs';
import { referenceLabel } from '../lib/references.mjs';
import { IntegrationIcon } from './integration-icon.mjs';
import { safeHref } from './markdown/urls.mjs';
import { useFirstIntersection } from './use-first-intersection.mjs';

/** @import { RefObject } from 'preact' */
/** @import {Markup} from '../types.d.ts' */
/** @import {Reference} from '../lib/references.d.ts' */

const stateMarks = { open: '○', closed: '✓', merged: '⇄', unknown: '↗' };

/**
 * A page may hold more links than the daemon takes requests at once, and HTTP/2
 * sends them all, so the lookups take turns.
 */
const inTurn = limited(REFERENCE_LOOKUPS);

/**
 * Read metadata only from the daemon, under the current session's access.
 * @param {string} ref - Reference address or shorthand
 * @param {AbortSignal} signal - Cancellation signal
 * @param {string} [project] - Project required for a bare issue key
 * @returns {Promise<Reference|null>} Visible reference
 */
export const resolveReference = async (ref, signal, project) => {
  const params = new URLSearchParams({ ref });
  if (project) {
    params.set('project', project);
  }
  const response = await inTurn(async () => {
    signal.throwIfAborted();
    const answer = await api.get(`/references/resolve?${params}`, { signal });
    return answer;
  });
  return response.item;
};

/**
 * A forge or person marker that stays readable when an avatar is unavailable.
 * @param {{item:Reference}} props - Reference data
 * @returns {Markup} The marker
 */
export const ReferenceMark = ({ item }) => {
  const mark = item.id
    ? item.title.slice(0, 1).toUpperCase()
    : stateMarks[item.state ?? 'unknown'];
  return html`<span class="reference-mark" aria-hidden="true"
    >${item.host ? html`<${IntegrationIcon} kind=${item.host} size="small" />` : null}${mark}</span
  >`;
};

/**
 * Read-only tooltip content, rendered as text nodes.
 * @param {{item:Reference,id:string}} props - Visible metadata
 * @returns {Markup} Reference details
 */
const Details = ({ item, id }) =>
  html`<span class="reference-details" id=${id} role="tooltip">
    <strong>${item.title || referenceLabel(item)}</strong>
    ${item.state ? html`<span>State · ${item.state}</span>` : null}
    ${item.roles?.length ? html`<span>${item.roles.join(', ')}</span>` : null}
    ${item.labels?.length ? html`<span>Labels · ${item.labels.join(', ')}</span>` : null}
    ${item.assignee ? html`<span>Assignee · ${item.assignee}</span>` : null}
    ${item.body ? html`<span>${cutText(item.body, 240)}</span>` : null}
  </span>`;

/**
 * Resolve visible links and recheck when their hover card opens.
 * @param {{refText:string,project?:string,resolve:typeof resolveReference,enabled:boolean}} input - Reference and activation
 * @returns {{ ref: string; project?: string; item: Reference | null } | null} Resolve visible links and recheck when their hover card opens.
 */
const useResolved = ({ refText, project, resolve, enabled }) => {
  const [resolved, setResolved] = useState(
    /** @type {{ref:string,project?:string,item:Reference|null}|null} */ (null)
  );
  useEffect(() => {
    if (!enabled) {
      return undefined;
    }
    const controller = new AbortController();
    /** Refresh reference data using current daemon permissions. */
    const load = async () => {
      try {
        const item = await resolve(refText, controller.signal, project);
        if (!controller.signal.aborted) {
          setResolved({ ref: refText, project, item });
        }
      } catch {
        if (!controller.signal.aborted) {
          setResolved({ ref: refText, project, item: null });
        }
      }
    };
    void load();
    return () => controller.abort();
  }, [enabled, refText, project, resolve]);
  return resolved?.ref === refText && resolved.project === project
    ? resolved
    : null;
};

/**
 * Resolve pasted links as they enter the viewport.
 * @param {boolean} enabled - Whether a link needs an initial lookup
 * @returns {{ element: RefObject<HTMLSpanElement | null>; visible: boolean }} The element and visible.
 */
const useVisibleReference = enabled => {
  const element = useRef(/** @type {HTMLSpanElement|null} */ (null));
  const [visible, setVisible] = useState(false);
  useFirstIntersection(element, enabled, setVisible);
  return { element, visible };
};

/**
 * Keep the hover card open while the pointer traverses or the link has focus.
 * @returns {{ open: boolean; events: { onFocus: () => void; onBlur: () => void; onMouseEnter: () => void; onMouseLeave: () => void; onKeyDown: (event: KeyboardEvent) => void } }} The preview's open state and its pointer, focus, and keyboard handlers.
 */
const useHover = () => {
  const [pointed, hover] = useState(false);
  const [focused, focus] = useState(false);
  return {
    open: pointed || focused,
    events: {
      /**
       * Show details while using the keyboard.
       * @returns {void} No return value.
       */
      onFocus: () => focus(true),
      /**
       * Hide details when keyboard focus leaves.
       * @returns {void} No return value.
       */
      onBlur: () => focus(false),
      /**
       * Show details when the pointer enters.
       * @returns {void} No return value.
       */
      onMouseEnter: () => hover(true),
      /**
       * Hide details when the pointer leaves.
       * @returns {void} No return value.
       */
      onMouseLeave: () => hover(false),
      /** @param {KeyboardEvent} event - Allow Escape to dismiss details. */
      onKeyDown: event => {
        if (event.key === 'Escape') {
          focus(false);
          hover(false);
        }
      },
    },
  };
};

/**
 * Render escaped, authorized metadata in a compact chip.
 * @param {{item:Reference}} props - Authorized metadata
 * @returns {Markup} Markup for the reference mark, or no content when hidden.
 */
const ChipLabel = ({ item }) =>
  html`<${ReferenceMark} item=${item} />
    <span>${referenceLabel(item)}</span>
    ${item.title && !item.id ? html`<span class="reference-title">${item.title}</span>` : null}`;

/**
 * Render a link as a chip after permission-checked resolution.
 * @param {{refText:string,children?:Markup,initial?:Reference,project?:string,resolve?:typeof resolveReference}} props - Link text and optional cached job summary
 * @returns {Markup} Link or reference chip
 */
export const ReferenceChip = ({
  refText,
  children,
  initial,
  project,
  resolve = resolveReference,
}) => {
  const id = useId();
  const { open, events } = useHover();
  const { element, visible } = useVisibleReference(!initial);
  const base = useResolved({
    refText,
    project,
    resolve,
    enabled: visible && !open,
  });
  const detail = useResolved({ refText, project, resolve, enabled: open });
  const checked = open ? (detail ?? base) : base;
  const item = checked ? checked.item : initial;
  const href = safeHref(item?.url ?? refText);
  const content = children ?? refText;
  if (!href) {
    return html`<span ref=${element} ...${events}>${content}</span>`;
  }
  return html`<${ReferenceAnchor}
    href=${href}
    item=${item}
    id=${id}
    element=${element}
    events=${events}
    open=${open}
    content=${content}
  />`;
};

/**
 * Render the link and its details after visibility checks have completed.
 * @param {{href:string,item?:Reference|null,id:string,element:{current:HTMLSpanElement|null},events:ReturnType<typeof useHover>['events'],open:boolean,content:Markup}} props - Link display
 * @returns {Markup} Markup for the chip label, or no content when hidden.
 */
const ReferenceAnchor = ({
  href,
  item,
  id,
  element,
  events,
  open,
  content,
}) => {
  const external = !href.startsWith('#/');
  const tooltip = item && open;
  return html`<span class="reference-wrap" ref=${element} ...${events}>
    <a
      class=${item ? `reference-chip ref-${item.state ?? 'unknown'}` : undefined}
      href=${href}
      target=${external ? '_blank' : undefined}
      rel=${external ? 'noopener noreferrer' : undefined}
      aria-describedby=${tooltip ? id : undefined}
    >
      ${item ? html`<${ChipLabel} item=${item} />` : content}
    </a>
    ${tooltip ? html`<${Details} item=${item} id=${id} />` : null}
  </span>`;
};

/**
 * Render one job's links in the header, overview or queue.
 * @param {{links?:{issues:Reference[],board?:string,milestone?:string}, grouping?:boolean}} props - Stored associations
 * @returns {Markup} Linked issues
 */
export const IssueLinks = ({ links, grouping = false }) => {
  if (!links) {
    return null;
  }
  const { issues, board, milestone } = links;
  const showBoard = grouping && board;
  const showMilestone = grouping && milestone;
  if (!issues.length && !showBoard && !showMilestone) {
    return null;
  }
  return html`<div class="issue-links">
    ${issues.map(
      item => html`
        <${ReferenceChip}
          key=${item.url}
          refText=${item.url}
          initial=${item.title ? item : undefined}
        />
      `
    )}
    ${showBoard ? html`<span>Board · ${board}</span>` : null}
    ${showMilestone ? html`<span>Milestone · ${milestone}</span>` : null}
  </div>`;
};
