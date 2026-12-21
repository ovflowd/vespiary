import { useLayoutEffect, useRef, useState } from 'preact/hooks';

import { html } from '../lib/html.mjs';
import { Markdown } from './markdown/index.mjs';
import { parseMarkdown } from './markdown/parse.mjs';
import { renderNodes } from './markdown/render.mjs';

export { Markdown };
export { InlineCode } from './markdown/inline-code.mjs';

/** @import { Markup } from '../types.d.ts' */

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

/** Measure the rendered reference after it loads and when its size changes.
 * @param {{body:string,openRouteLinksInNewTab?:boolean}} props - Markdown reference and navigation policy
 */
export const ClampedMarkdown = ({ body, openRouteLinksInNewTab }) => {
  const [expanded, setExpanded] = useState(false);
  const [clipped, setClipped] = useState(false);
  const ref = useRef(/** @type {HTMLDivElement|null} */ (null));
  useLayoutEffect(() => {
    const node = ref.current;
    const content = node?.firstElementChild;
    if (!node || !content || expanded) {
      return undefined;
    }
    const observer = new ResizeObserver(() =>
      setClipped(node.scrollHeight > node.clientHeight + 1)
    );
    observer.observe(node);
    observer.observe(content);
    return () => observer.disconnect();
  }, [body, expanded]);
  return html`<div
      ref=${ref}
      class=${expanded ? 'markdown-preview' : 'markdown-preview clamped'}
      inert=${!expanded && clipped}
    >
      <${Markdown}
        source=${body}
        lazy
        softBreaks
        variant="compact"
        openRouteLinksInNewTab=${openRouteLinksInNewTab}
      />
    </div>
    ${expanded || clipped ? html`<button type="button" class="ghost small" aria-expanded=${expanded} onClick=${() => setExpanded(!expanded)}>${expanded ? 'Show less' : 'Show more'}</button>` : null}`;
};
