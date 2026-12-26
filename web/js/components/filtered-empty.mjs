import { html } from '../lib/html.mjs';
import { Empty } from './ui/empty.mjs';

/** @import { Markup } from '../types.d.ts' */
/**
 * Explains an empty filtered list and gives the user a way back to all results.
 * @param {{title:string, onReset:()=>void}} props - Result heading and reset action
 * @returns {Markup} Markup for the empty.
 */
export const FilteredEmpty = ({ title, onReset }) =>
  html`<${Empty} icon="search" title=${title}>
    <button type="button" onClick=${onReset}>Reset filters</button>
  <//>`;
