import { SelectField } from '../../components/fields/select-field.mjs';
import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { toast, toastError } from '../../lib/toast.mjs';

/** @import { Markup } from '../../types.d.ts' */

const AUTO = { value: 'auto', label: 'Without asking' };
const ASK = { value: 'ask', label: 'Ask first' };
const DENY = { value: 'deny', label: 'Never' };

/** What each field of the policy allows, in words. */
const POLICY_CHOICES = [
  {
    key: 'outboxFetch',
    label: 'Take files from the outbox',
    options: [AUTO, ASK, DENY],
  },
  {
    key: 'readFetch',
    label: 'Read files from read-only folders',
    options: [ASK, DENY],
  },
  {
    key: 'writes',
    label: 'Put files into the inbox',
    options: [ASK, DENY],
  },
  {
    key: 'queueWhileAsleep',
    label: 'Files for the inbox while the node sleeps',
    options: [
      { value: 'queue', label: 'Keep until it wakes' },
      { value: 'refuse', label: 'Refuse' },
    ],
  },
];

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
   * @param {(typeof POLICY_CHOICES)[number]} field - The field
   * @param {string} value - Its new value
   * @returns {Promise<void>}
   */
  const save = async ({ key, label, options }, value) => {
    try {
      await api.patch(`/nodes/${encodeURIComponent(node.id)}/files/policy`, {
        [key]: key === 'queueWhileAsleep' ? value === 'queue' : value,
      });
      const chosen = options.find(option => option.value === value)?.label;
      toast(`${node.name}. ${label}: ${chosen}.`, 'ok');
      await reload();
    } catch (error) {
      toastError(error);
    }
  };

  return html`<section class="stack">
    <h3>What the orchestrator can do</h3>
    <p class="muted small">
      These limit what the orchestrator does without asking. What an owner does
      here or in the CLI takes effect at once.
    </p>
    <div class="form-grid">
      ${POLICY_CHOICES.map(
        field =>
          html`<${SelectField}
            label=${field.label}
            value=${shownPolicy(field.key, node.policy[field.key])}
            onChange=${(/** @type {string} */ value) => void save(field, value)}
            options=${field.options}
          />`
      )}
    </div>
  </section>`;
};
