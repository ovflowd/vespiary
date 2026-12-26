import { Tooltip } from '../components/tooltip.mjs';
import { api } from './api.mjs';
import { html } from './html.mjs';
import { href, jobPath } from './router.mjs';
import { useResource } from './use-resource.mjs';

/** @import { Markup } from '../types.d.ts' */

/** Mounted only while a reference is hovered or focused.
 * @param {{id:string}} props - Job id */
function Preview({ id }) {
  const { data } = useResource(
    signal => api.get(`/jobs/${encodeURIComponent(id)}`, { signal }),
    [id]
  );
  if (!data) {
    return id;
  }
  return html`<strong>${data.title}</strong><br />${data.state} ·
    ${data.provider} · ${new Date(data.createdAt).toLocaleString()}
    ${data.relations?.map((/** @type {any} */ edge) => html`<br />${edge.type} · ${edge.title}`)}`;
}

/** @param {string} value - Job id with optional hash
 * @param {boolean} [blank] - Preserve the current draft */
export function jobReference(value, blank = false) {
  const id = value.replace(/^#/, '');
  return html`<${Tooltip}
    toggleOnClick=${false}
    description=${null}
    content=${html`<${Preview} id=${id} />`}
  >
    <a
      class="md-reference"
      href=${href(jobPath(id))}
      target=${blank ? '_blank' : undefined}
      rel="noopener noreferrer"
      >${value}</a
    ><//
  >`;
}

/** @param {string} text - Plain transcript */
export function jobWords(text) {
  if (!text.includes('j_')) {
    return text;
  }
  return text
    .split(/(?<![\w/])(#?j_[a-z0-9]{22})\b/g)
    .map((part, i) => (i % 2 && i < 128 ? jobReference(part) : part));
}

/** @param {string} id - Destination
 * @param {Markup} anchor - Existing link */
export function previewLink(id, anchor) {
  return html`<${Tooltip}
    description=${null}
    toggleOnClick=${false}
    content=${html`<${Preview} id=${id} />`}
    >${anchor}<//
  >`;
}
