import { useRef } from 'preact/hooks';

import { PROVIDERS } from '../lib/constants.mjs';
import { html } from '../lib/html.mjs';

/**
 * Reorder complete targets so model tags and effort travel with the provider.
 * @param {{draft:any,edit:(next:any)=>void}} props - Swarm settings draft
 */
export const Failover = ({ draft, edit }) => {
  const dragging = useRef(-1);
  /** @type {string[]} */
  const allowed = draft.allowedProviders ?? PROVIDERS.map(p => p.id);
  /** @type {string[]} */
  const chain = draft.fallbacks ?? [];
  /**
   * Move one target by drag or keyboard.
   * @param {number} from - Source
   * @param {number} to - Destination
   */
  const move = (from, to) => {
    if (from < 0 || from >= chain.length) {
      return;
    }
    const fallbacks = [...chain];
    fallbacks.splice(to, 0, ...fallbacks.splice(from, 1));
    edit({ ...draft, fallbacks });
  };
  return html`<fieldset class="form">
    <legend>Failover order</legend>
    <ol>
      ${chain.map(
        (target, i) =>
          html`<li
            draggable="true"
            onDragStart=${() => {
              dragging.current = i;
            }}
            onDragEnd=${() => {
              dragging.current = -1;
            }}
            onDragOver=${(/** @type {DragEvent} */ e) => e.preventDefault()}
            onDrop=${(/** @type {DragEvent} */ e) => {
              e.preventDefault();
              move(dragging.current, i);
            }}
          >
            ${target}
            <button
              type="button"
              disabled=${!i}
              aria-label=${`Move ${target} up`}
              onClick=${() => move(i, i - 1)}
            >
              Up
            </button>
            <button
              type="button"
              disabled=${i === chain.length - 1}
              aria-label=${`Move ${target} down`}
              onClick=${() => move(i, i + 1)}
            >
              Down
            </button>
          </li>`
      )}
    </ol>
    <strong>Allowed providers</strong>
    ${PROVIDERS.map(({ id, label }) => html`<label><input type="checkbox" checked=${allowed.includes(id)} onChange=${() => edit({ ...draft, allowedProviders: allowed.includes(id) ? allowed.filter(p => p !== id) : [...allowed, id] })} /> ${label}</label>`)}
  </fieldset>`;
};

/** @param {any} job - Queue row */
export const capacityNote = job =>
  job.state === 'queued' && job.metadata?.waitingForCapacity
    ? html`<div>
        ${job.metadata.waitingForCapacity.providers ? job.metadata.waitingForCapacity.reason : 'Waiting for capacity'}
        ${!job.metadata.waitingForCapacity.providers && job.metadata.waitingForCapacity.until ? `until ${new Date(job.metadata.waitingForCapacity.until).toLocaleString()}` : ''}
      </div>`
    : null;
