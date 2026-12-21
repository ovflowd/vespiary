import { useState } from 'preact/hooks';

import { exportAction, useBulk } from '../lib/bulk.mjs';
import { html } from '../lib/html.mjs';
import { href } from '../lib/router.mjs';
import { IntegrationIcon } from './integration-icon.mjs';
import { Badge } from './ui.mjs';

/** @import {Listing} from '../lib/marketplace.mjs' */
/** @import {Markup} from '../types.d.ts' */

/**
 * Preserve browse state across detail links and browser history.
 * @param {string} path - Destination
 * @param {URLSearchParams} query - Filters
 * @returns {string} Dashboard link
 */
export const catalogueHref = (path, query) =>
  href(query.size ? `${path}?${query}` : path);

/**
 * @param {{item:Listing}} props - Listing
 * @returns {Markup} Category and capability badges
 */
export const Tags = ({ item }) =>
  html`<span class="market-tags"
    >${item.tags.map(tag => html`<${Badge} plain=${true}>${tag}<//>`)}</span
  >`;

/** @param {Listing} item - Result, including the installation scope if any */
const resultKey = item =>
  JSON.stringify([
    item.path ?? item.destination,
    item.id,
    item.category,
    item.icon,
    item.node,
  ]);

/** @param {Listing} item - Result */
const resultLabel = item =>
  item.selectionScope ? `${item.name} (${item.selectionScope})` : item.name;

/** @param {{count:number,total:number,selectAll:()=>unknown,clear:()=>void,download:()=>unknown}} props - Section selection and export */
const ExportBar = ({ count, total, selectAll, clear, download }) =>
  html`<div class="row control-row" role="group" aria-label="Bulk actions">
    <span role="status">${count} selected</span>
    <button
      type="button"
      class="small ghost"
      onClick=${selectAll}
      disabled=${count === total}
    >
      Select all
    </button>
    <button
      type="button"
      class="small ghost"
      onClick=${clear}
      disabled=${!count}
    >
      Clear selection
    </button>
    <button type="button" class="small" onClick=${download} disabled=${!count}>
      Export
    </button>
  </div>`;

/** @param {{item:Listing,path:string,query:URLSearchParams,checkbox:Markup}} props - Entry and its optional selection control */
const ResultCard = ({ item, path, query, checkbox }) =>
  html`<div class="market-result">
    ${checkbox}<a
      class="market-entry"
      href=${item.destination ? href(item.destination) : catalogueHref(`${item.path ?? path}/${encodeURIComponent(item.id)}`, query)}
    >
      <${IntegrationIcon} kind=${item.icon} group=${item.category} />
      <span class="market-copy"
        ><strong>${item.name}</strong
        ><span class="muted small">${item.description}</span
        ><${Tags} item=${item}
      /></span>
      <span class="small muted market-meta">${item.meta}</span></a
    >
  </div>`;

/** @param {{title?:string,selecting:boolean,toggle:()=>void,empty:boolean}} props - Section title and its selection switch */
const SelectHeader = ({ title, selecting, toggle, empty }) =>
  html`<div class="row between">
    ${title ? html`<h2>${title}</h2>` : null}
    ${
      empty
        ? null
        : html`<button
            type="button"
            class="small"
            aria-label=${title ? `Select ${title}` : 'Select results'}
            aria-pressed=${String(selecting)}
            onClick=${toggle}
          >
            Select
          </button>`
    }
  </div>`;

/**
 * @param {{items:Listing[],all?:Listing[],path:string,query:URLSearchParams,title?:string}} props - Visible entries
 * @returns {Markup} Browsable cards with optional selection for export
 */
export const Results = ({ items, all = items, path, query, title }) => {
  const [selecting, setSelecting] = useState(false);
  const { check, selected, clear, selectAll } = useBulk(
    title ? 'installed' : 'marketplace',
    all,
    resultKey,
    resultLabel
  );
  const params = new URLSearchParams(query);
  if (path === '/integrations/marketplace') {
    params.set('from', 'marketplace');
  }
  /** Start or finish selecting results in this section. */
  const toggle = () => {
    clear();
    setSelecting(!selecting);
  };
  /** Export the selected entries across the current result set. */
  const download = () =>
    exportAction(
      title ? 'installed' : 'marketplace',
      selected.map(item => ({
        id: item.path ? `${item.path}/${item.id}` : item.id,
        title: item.name,
        scope: item.selectionScope,
      }))
    ).run();
  return html`<div class="stack">
    <${SelectHeader} ...${{ title, selecting, toggle, empty: !all.length }} />
    ${
      selecting && all.length
        ? html`<${ExportBar}
            count=${selected.length}
            total=${all.length}
            ...${{ selectAll, clear, download }}
          />`
        : null
    }
    <div class="market-list">
      ${items.map(
        item =>
          html`<${ResultCard}
            key=${resultKey(item)}
            ...${{ item, path, query: params }}
            checkbox=${selecting ? check(item) : null}
          />`
      )}
    </div>
  </div>`;
};
