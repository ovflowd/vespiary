import { useLayoutEffect, useRef, useState } from 'preact/hooks';

import { classes, html } from '../lib/html.mjs';
import { Icon } from './icons.mjs';

/** @import { ComponentChildren, RefObject, VNode } from 'preact' */
/** @import { Markup } from '../types.d.ts' */

/**
 * Where a navigation key moves in a tab list.
 *
 * @param {string} key - The pressed key
 * @param {number} index - Index of the selected tab
 * @param {number} count - Number of tabs
 * @param {boolean} vertical - Use up and down in a sidebar
 * @returns {number | null} Index of the tab to select, or null for keys that do
 * not move
 */
const moveTo = (key, index, count, vertical) => {
  switch (key) {
    case vertical ? 'ArrowDown' : 'ArrowRight':
      return (index + 1) % count;
    case vertical ? 'ArrowUp' : 'ArrowLeft':
      return (index - 1 + count) % count;
    case 'Home':
      return 0;
    case 'End':
      return count - 1;
    default:
      return null;
  }
};

/**
 * Marks the ends a list scrolls past, which the stylesheet fades out:
 * `data-more` holds `start`, `end`, both or nothing.
 *
 * @param {HTMLElement} list - A tab list, or the sidebar's pages
 * @param {boolean} [vertical] - Whether it scrolls up and down
 * @returns {void}
 */
export const markOverflow = (list, vertical) => {
  const [from, shown, all] = vertical
    ? [list.scrollTop, list.clientHeight, list.scrollHeight]
    : [list.scrollLeft, list.clientWidth, list.scrollWidth];
  const more = [];
  if (from > 1) {
    more.push('start');
  }
  if (from + shown < all - 1) {
    more.push('end');
  }

  const value = more.join(' ');
  if (value) {
    list.dataset.more = value;
  } else {
    delete list.dataset.more;
  }
};

/**
 * Scrolls a tab list sideways so that its selected tab shows whole. Only the
 * list moves: `scrollIntoView` would scroll the page too.
 *
 * @param {Element} list - The tab list
 * @returns {void}
 */
const revealSelected = list => {
  const tab = list.querySelector('[aria-selected="true"]');
  if (!tab) {
    return;
  }

  const rect = list.getBoundingClientRect();
  // Clear of the 2rem end fades. At the row's true ends the scroll stops
  // short of that, and no fade is drawn there.
  const fade =
    2 * Number.parseFloat(getComputedStyle(document.documentElement).fontSize);
  const shown = { left: rect.left + fade, right: rect.right - fade };
  const box = tab.getBoundingClientRect();
  // Whole pixels, so a fraction of the tab's edge is never left out. A tab
  // wider than the row keeps its start in view: its name is what matters.
  if (box.left < shown.left) {
    list.scrollLeft -= Math.ceil(shown.left - box.left);
  } else if (box.right > shown.right) {
    list.scrollLeft += Math.floor(
      Math.min(box.right - shown.right, box.left - shown.left)
    );
  }
};

/**
 * Keeps the selected tab in view, also when it is another one or its width
 * settles after the first paint, and a tab list's `data-more` current as it
 * scrolls or resizes, and as tabs come, go or change width. A ref callback,
 * so the list needs no hooks.
 *
 * @param {HTMLElement} list - The tab list
 * @returns {() => void} Stops watching it
 */
const followTabs = list => {
  /**
   * Marks the ends the list scrolls past now.
   * @returns {void} No return value.
   */
  const mark = () => markOverflow(list);
  /** Shows the selected tab whole after a change. */
  const settle = () => {
    revealSelected(list);
    mark();
  };
  const resized = new ResizeObserver(settle);
  /** Watches the list and each of its tabs, and marks it now. */
  const watch = () => {
    resized.observe(list);
    for (const tab of list.children) {
      resized.observe(tab);
    }
    settle();
  };
  const changed = new MutationObserver(watch);
  watch();
  changed.observe(list, {
    childList: true,
    subtree: true,
    attributeFilter: ['aria-selected'],
  });
  list.addEventListener('scroll', mark, { passive: true });

  return () => {
    resized.disconnect();
    changed.disconnect();
    list.removeEventListener('scroll', mark);
  };
};

/**
 * @typedef {{id:string,label:Markup,text?:string,group?:string,icon?:string,count?:number,calm?:boolean}} Tab - A calm count asks nothing of the reader
 * @typedef {{tabs:Tab[],value:string,onChange:(id:string)=>void,label:string,primary?:boolean,vertical?:boolean}} TabsProps
 */

/**
 * @param {Tab} tab - A tab as plain text for the native pickers
 * @returns {ComponentChildren} The plain label shown for a tab in the native picker.
 */
const optionText = ({ label, text, count }) =>
  count ? `${text ?? label} (${count})` : (text ?? label);

/** @param {Tab[]} tabs - Measurable tabs
 * @param {string} value - Always keep the selected tab visible
 * @returns {{ root: RefObject<HTMLDivElement | null>; hidden: string[] }} The root and hidden.
 */
const useOverflow = (tabs, value) => {
  const root = useRef(/** @type {HTMLDivElement|null} */ (null));
  const [hidden, setHidden] = useState(/** @type {string[]} */ ([]));
  const ids = JSON.stringify(tabs.map(tab => tab.id));
  useLayoutEffect(() => {
    const bar = root.current;
    if (!bar) {
      return;
    }
    const buttons = Array.from(
      /** @type {NodeListOf<HTMLButtonElement>} */ (
        bar.querySelectorAll('[role="tab"]')
      )
    );
    const list = bar.querySelector('.tabs');
    if (!list) {
      return;
    }
    /** Fit the remaining tabs after reserving the selection and More. */
    const fit = () => {
      const gap = Number.parseFloat(getComputedStyle(list).columnGap);
      const widths = buttons.map(
        button => button.getBoundingClientRect().width + gap
      );
      let room = bar.clientWidth + gap;
      const overflow = [];
      if (widths.reduce((sum, width) => sum + width, 0) > room) {
        const rem = Number.parseFloat(
          getComputedStyle(document.documentElement).fontSize
        );
        room -= 6 * rem + gap;
        room -=
          widths[buttons.findIndex(button => button.dataset.tab === value)] ??
          0;
        for (const [index, button] of buttons.entries()) {
          const id = button.dataset.tab;
          if (id && id !== value) {
            room -= widths[index] ?? 0;
            if (room < 0) {
              overflow.push(id);
            }
          }
        }
      }
      setHidden(overflow);
    };
    const observer = new ResizeObserver(fit);
    observer.observe(bar);
    for (const button of buttons) {
      observer.observe(button);
    }
    fit();
    return () => observer.disconnect();
  }, [ids, value]);
  return { root, hidden };
};

/**
 * Reserve room for the selection and More before fitting the remaining tabs.
 * Offscreen buttons stay measurable as labels, counts and fonts change.
 * @param {TabsProps} props - Page navigation
 * @returns {Markup} Sticky tabs and a native picker for overflow
 */
const PrimaryTabs = props => {
  const { tabs, value, onChange, label } = props;
  const { root, hidden } = useOverflow(tabs, value);
  const pendingFocus = useRef('');
  useLayoutEffect(() => {
    if (pendingFocus.current === value && !hidden.includes(value)) {
      pendingFocus.current = '';
      const button = /** @type {HTMLButtonElement|null|undefined} */ (
        root.current?.querySelector('button[aria-selected="true"]')
      );
      button?.focus();
    }
  }, [value, hidden]);
  /** @param {string} id - Filtering can replace the focused button during selection. */
  const select = id => {
    pendingFocus.current = id === value ? '' : id;
    onChange(id);
  };
  return html`<div ref=${root} class="primary-tabs">
    <${TabList} ...${props} hidden=${hidden} onChange=${select} />
    ${
      hidden.length
        ? html`<select
            aria-label=${`More ${label}`}
            value=""
            onChange=${(/** @type {Event} */ event) => select(/** @type {HTMLSelectElement} */ (event.currentTarget).value)}
          >
            <option value="" disabled>More</option>
            ${tabs.filter(tab => hidden.includes(tab.id)).map(tab => html`<option value=${tab.id}>${optionText(tab)}</option>`)}
          </select>`
        : null
    }
  </div>`;
};

/**
 * @param {TabsProps} props - Grouped navigation with a compact native picker
 * @returns {VNode} Markup for the tab list.
 */
const VerticalTabs = props => {
  const { tabs, label, value, onChange } = props;
  const groups = Object.groupBy(tabs, tab => tab.group ?? '');
  return html`<div class="vertical-tabs">
    <${TabList} ...${props} />
    <select
      aria-label=${label}
      value=${value}
      onChange=${(/** @type {Event} */ event) => onChange(/** @type {HTMLSelectElement} */ (event.currentTarget).value)}
    >
      ${Object.entries(groups).map(([group, items]) => {
        const options = items?.map(
          tab => html`<option value=${tab.id}>${optionText(tab)}</option>`
        );
        return group
          ? html`<optgroup label=${group}>${options}</optgroup>`
          : options;
      })}
    </select>
  </div>`;
};

/**
 * @param {TabsProps} props - Accessible tabs, optionally sticky with overflow
 * @returns {VNode} Markup for the vertical tabs.
 */
export const Tabs = props => {
  if (props.vertical) {
    return html`<${VerticalTabs} ...${props} />`;
  }
  if (props.primary) {
    return html`<${PrimaryTabs} ...${props} />`;
  }
  return TabList(props);
};

/**
 * A tab's icon, label and count as one list, so that no space leads its text.
 *
 * @param {Tab} tab - The tab
 * @returns {Markup[]} A tab's icon, label and count as one list, so that no space leads its text.
 */
const contentOf = ({ icon, label, count, calm }) => [
  icon ? html`<${Icon} name=${icon} />` : null,
  label,
  count
    ? html`<span class=${classes('count', calm && 'calm')}>${count}</span>`
    : null,
];

/** Keyed like the tabs, so the focused one survives when others come and go.
 * @param {string} group - Name above the tabs of a vertical list
 * @returns {VNode} Markup for the tab group.
 */
const groupHeading = group =>
  html`<span key=${`group-${group}`} class="tab-group" role="presentation"
    >${group}</span
  >`;

/**
 * @param {TabsProps & {hidden?:string[]}} props - Arrow keys, Home and End move among all tabs
 * @returns {VNode} Markup for the tabs.
 */
const TabList = ({
  tabs,
  value,
  onChange,
  label,
  primary,
  vertical = false,
  hidden = [],
}) => {
  /** @param {KeyboardEvent} event - A key pressed on a tab */
  const onKeyDown = event => {
    // Alt and an arrow is the browser's way back and forward.
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) {
      return;
    }
    const index = tabs.findIndex(tab => tab.id === value);
    const next = moveTo(event.key, index, tabs.length, vertical);
    if (next === null) {
      return;
    }

    event.preventDefault();
    const tab = tabs[next];
    if (!tab) {
      return;
    }

    onChange(tab.id);
    const list = /** @type {HTMLElement} */ (event.currentTarget);
    /** @type {HTMLElement | null} */ (
      list.querySelector(`[data-tab="${tab.id}"]`)
    )?.focus();
  };

  return html`<div
    aria-orientation=${vertical ? 'vertical' : undefined}
    ref=${primary || vertical ? undefined : followTabs}
    class="tabs"
    role="tablist"
    aria-label=${label}
    onKeyDown=${onKeyDown}
  >
    ${tabs.flatMap((tab, index) => {
      const button = html`<button
        key=${tab.id}
        type="button"
        role="tab"
        id=${`tab-${tab.id}`}
        data-tab=${tab.id}
        class=${hidden.includes(tab.id) ? 'tab-overflow' : undefined}
        aria-current=${vertical && tab.id === value ? 'page' : undefined}
        aria-selected=${tab.id === value ? 'true' : 'false'}
        aria-controls=${tab.id === value ? `panel-${tab.id}` : undefined}
        tabindex=${tab.id === value ? 0 : -1}
        onClick=${() => onChange(tab.id)}
      >
        ${contentOf(tab)}
      </button>`;
      if (vertical && tab.group && tab.group !== tabs[index - 1]?.group) {
        return [groupHeading(tab.group), button];
      }
      return button;
    })}
  </div>`;
};

/**
 * The panel of the selected tab.
 *
 * @param {{ id: string, class?: string, children: Markup }} props - Id of the tab it belongs
 * to, and its content
 * @returns {Markup} The tab panel
 */
export const TabPanel = ({ id, class: extra, children }) =>
  html`<div
    role="tabpanel"
    class=${extra}
    id=${`panel-${id}`}
    aria-labelledby=${`tab-${id}`}
    tabindex="0"
  >
    ${children}
  </div>`;
