import { html } from '../../lib/html.mjs';
import { SkeletonText } from '../skeleton.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * The three states of a loaded list: a placeholder while loading, the empty state,
 * or the content.
 *
 * @param
 * {{ loading?: boolean, skeleton?: Markup, empty: boolean, fallback: Markup, children: Markup }}
 * props - Whether it loads or is empty, the empty state and the content
 * @returns {Markup} What fits the state
 */
export const Loaded = ({ loading, skeleton, empty, fallback, children }) => {
  if (loading) {
    return skeleton ?? html`<${SkeletonText} />`;
  }

  return empty ? fallback : children;
};
