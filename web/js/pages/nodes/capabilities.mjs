import { useState } from 'preact/hooks';

import { confirmAction } from '../../components/dialog.mjs';
import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { DENIED, isAdmin } from '../../lib/rights.mjs';
import { href } from '../../lib/router.mjs';
import { toast, toastError } from '../../lib/toast.mjs';

/** @import { Markup } from '../../types.d.ts' */

/** Every capability, in the order the API keeps them, with what it means. */
const CAPABILITIES = /** @type {const} */ ([
  ['agents', 'Agents', 'Leases and runs agent jobs'],
  ['runners', 'Runners', 'Hosts runner pools of any kind'],
  ['files', 'Files', 'Shares folders its own config names'],
]);

/**
 * Asks before switching `agents` off, since the node then takes no new jobs.
 *
 * @param {any} node - The node
 * @returns {Promise<boolean>} False when the user backed out
 */
const confirmNoAgents = node =>
  confirmAction({
    title: `Stop running agents on ${node.name}?`,
    body: 'It finishes the jobs it is running and leases no new ones until you switch agents back on. Its accounts and agent CLIs stay where they are.',
    confirmLabel: 'Switch off agents',
  });

/**
 * Where a runner node's pools are managed. How instances that sign in one by
 * one (Codex) do it is there, with the pool.
 *
 * @returns {Markup} The note
 */
const RunnersNote = () =>
  html`<p class="muted small">
    Its pools are under
    <a href=${href('/integrations/runners')}>Integrations → Runners</a>.
  </p>`;

/**
 * What a capability's box says on hover: what it does, or why the node can't
 * serve it.
 *
 * @param {any} node - The node
 * @param {boolean} available - Whether the node supports it
 * @param {string} hint - What it does
 * @returns {string} The title
 */
const capabilityTitle = (node, available, hint) =>
  available ? hint : `Not available on ${node.platform}`;

/**
 * The capability checkboxes of a node. Ones its platform cannot serve are
 * shown but disabled, so the reason is visible instead of the option missing;
 * all are, with why, for anyone but an owner.
 *
 * @param {{ node: any, reload: () => Promise<void> }} props - The node and a
 * reload
 * @returns {Markup} The fieldset
 */
export const NodeCapabilities = ({ node, reload }) => {
  const [busy, setBusy] = useState(false);
  /** @type {string[]} */
  const current = node.capabilities ?? [];
  /** @type {string[]} */
  const supported = node.supported ?? [];
  const admin = isAdmin();

  /**
   * Switches one capability on or off, as its checkbox now says.
   *
   * @param {string} capability - The capability
   * @param {HTMLInputElement} input - Its checkbox
   * @returns {Promise<void>}
   */
  const change = async (capability, input) => {
    const on = input.checked;

    if (!on && capability === 'agents') {
      const ok = await confirmNoAgents(node);

      if (!ok) {
        // Nothing re-renders on a cancel, so put the box back by hand.
        input.checked = true;

        return;
      }
    }

    setBusy(true);

    try {
      await api.patch(
        `/nodes/${encodeURIComponent(node.id)}/capabilities`,
        on ? { enable: [capability] } : { disable: [capability] }
      );
      toast(`${node.name}: ${capability} ${on ? 'on' : 'off'}.`, 'ok');
      await reload();
    } catch (error) {
      input.checked = !on;
      toastError(error);
    } finally {
      setBusy(false);
    }
  };

  return html`<fieldset class="small" aria-busy=${busy ? 'true' : undefined}>
    <legend>Capabilities</legend>
    <div class="row">
      ${CAPABILITIES.map(([capability, label, hint]) => {
        const available = supported.includes(capability);

        return html`<label
          class="check"
          title=${admin ? capabilityTitle(node, available, hint) : DENIED.admin}
        >
          <input
            type="checkbox"
            checked=${current.includes(capability)}
            disabled=${!admin || busy || (!available && !current.includes(capability))}
            onChange=${(/** @type {Event} */ event) =>
              void change(
                capability,
                /** @type {HTMLInputElement} */ (event.currentTarget)
              )}
          />
          <span>${label}</span>
        </label>`;
      })}
    </div>
    ${current.includes('runners') ? html`<${RunnersNote} />` : null}
  </fieldset>`;
};
