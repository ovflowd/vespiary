import { useLayoutEffect, useRef, useState } from 'preact/hooks';

import { classes, html } from '../lib/html.mjs';
import { cutBelow, uncut } from './markdown/cut.mjs';
import { Markdown } from './markdown/index.mjs';
import { parseMarkdown } from './markdown/parse.mjs';
import { renderNodes } from './markdown/render.mjs';
import { scrollParents } from './tooltip-placement.mjs';

/** @import { RefObject } from 'preact' */

export { Markdown };
export { InlineCode } from './markdown/inline-code.mjs';

/** @import { Markup } from '../types.d.ts' */
/** @import { MarkdownProps } from './markdown/types.d.ts' */

/**
 * Format text inside a linked row without creating nested links.
 * @param {string} text - Message or title
 * @param {boolean} [linked] - Whether the text sits inside a link already
 * @returns {Markup} Escaped inline content
 */
export const inlineMarkdown = (text, linked = true) =>
  renderNodes(
    parseMarkdown(text, 'inline'),
    {
      props: { openRouteLinksInNewTab: true },
      prefix: 'md-row',
      firstHeading: 3,
    },
    linked
  );

/**
 * Cut the text again once it has loaded and when its size changes.
 * @param {RefObject<HTMLElement|null>} ref - The box
 * @param {string} body - Markdown in it
 * @param {boolean} expanded - Whether all of it shows
 * @param {()=>void} expand - Find in page has a match below the cut
 * @returns {boolean} Whether some of the text is hidden
 */
const useCut = (ref, body, expanded, expand) => {
  const [clipped, setClipped] = useState(false);
  useLayoutEffect(() => {
    const box = ref.current;
    const content = box?.firstElementChild;
    if (!box || !content || expanded) {
      return undefined;
    }
    let frame = 0;
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => setClipped(cutBelow(box)));
    });
    observer.observe(box);
    observer.observe(content);
    box.addEventListener('beforematch', expand);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      box.removeEventListener('beforematch', expand);
      uncut(box);
    };
  }, [body, expanded]);
  return clipped && !expanded;
};

/**
 * Markdown cut off after a few lines, or at the height its class sets, with a
 * button for the rest. A match of find in page and focus below the cut show
 * the rest too.
 * @param {{body:string,class?:string} & Omit<MarkdownProps,'source'|'class'>} props - Markdown, the class of its box and how to render it
 * @returns {Markup} The text and its button
 */
export const ClampedMarkdown = ({ body, class: extra, ...markdown }) => {
  const [expanded, setExpanded] = useState(false);
  const ref = useRef(/** @type {HTMLDivElement|null} */ (null));
  const hidden = useRef(/** @type {number|null} */ (null));
  /**
   * @param {boolean} all - Whether to show the whole text
   * @param {number} [above] - How far the box was scrolled
   */
  const show = (all, above = 0) => {
    hidden.current = above;
    setExpanded(all);
  };
  const clipped = useCut(ref, body, expanded, () => show(true));
  useLayoutEffect(() => {
    const box = ref.current;
    if (!box || hidden.current === null) {
      return;
    }
    if (expanded) {
      (scrollParents(box)[0] ?? window).scrollBy(0, hidden.current);
    } else {
      // The end of a long text is far below its start.
      box.scrollIntoView({ block: 'nearest' });
    }
  }, [expanded]);
  /** Focus went to a link the cut goes through, which scrolls the box.
   * @param {{currentTarget:HTMLElement}} event - Scroll of the box */
  const reveal = ({ currentTarget }) => {
    const { scrollTop } = currentTarget;
    if (!expanded && scrollTop) {
      // Browsers restore the offset once the text is cut off again.
      currentTarget.scrollTop = 0;
      show(true, scrollTop);
    }
  };
  return html`<div
      ref=${ref}
      class=${classes('markdown-preview', extra, !expanded && 'clamped', clipped && 'clipped')}
      onScroll=${reveal}
    >
      <${Markdown}
        lazy
        softBreaks
        variant="compact"
        ...${markdown}
        source=${body}
      />
    </div>
    ${expanded || clipped ? html`<button type="button" class="ghost small" aria-expanded=${expanded} onClick=${() => show(!expanded)}>${expanded ? 'Show less' : 'Show more'}</button>` : null}`;
};
