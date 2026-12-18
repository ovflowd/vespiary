import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { toast, toastError } from '../../lib/toast.mjs';

/** @import { Markup } from '../../types.d.ts' */

const POLICY_CHOICES = /** @type {const} */ ([
  ['outboxFetch', 'Outbox fetches', ['auto', 'ask', 'deny']],
  ['readFetch', 'Read-root fetches', ['ask', 'deny']],
  ['writes', 'Drops', ['ask', 'deny']],
  ['queueWhileAsleep', 'Drops while asleep', ['queue', 'refuse']],
]);

/**
 * A policy value as its select shows it: the queue switch is a boolean.
 *
 * @param {string} key - The field
 * @param {unknown} value - Its value
 * @returns {string} The option
 */
const shownPolicy = (key, value) => {
  if (key !== 'queueWhileAsleep') {
    return String(value);
  }

  return value ? 'queue' : 'refuse';
};

/**
 * The primary's narrowing of one node: how fetches and drops go. The node's
 * own config stays the ceiling, so nothing here can widen it.
 *
 * @param {{ node: any, reload: () => Promise<void> }} props - The node and a
 * reload
 * @returns {Markup} The selects
 */
export const PolicyControls = ({ node, reload }) => {
  /**
   * Saves one policy field.
   *
   * @param {string} key - The field
   * @param {string} value - Its new value
   * @returns {Promise<void>}
   */
  const save = async (key, value) => {
    try {
      await api.patch(`/nodes/${encodeURIComponent(node.id)}/files/policy`, {
        [key]: key === 'queueWhileAsleep' ? value === 'queue' : value,
      });
      toast(`${node.name}: ${key} is ${value}.`, 'ok');
      await reload();
    } catch (error) {
      toastError(error);
    }
  };

  return html`<section class="stack">
    <h3>What the orchestrator may do</h3>
    <p class="muted small">
      Admins act at once here and on the CLI; these narrow what the orchestrator
      does without asking.
    </p>
    <div class="row">
      ${POLICY_CHOICES.map(
        ([key, label, values]) =>
          html`<label class="small"
            >${label}
            <select
              value=${shownPolicy(key, node.policy[key])}
              onChange=${(/** @type {Event} */ event) =>
                void save(
                  key,
                  /** @type {HTMLSelectElement} */ (event.currentTarget).value
                )}
            >
              ${values.map(value => html`<option value=${value}>${value}</option>`)}
            </select></label
          >`
      )}
    </div>
  </section>`;
};
