import { html } from '../lib/html.mjs';
import { INSTALL_HELPER } from '../lib/updates.mjs';
import { ActionButton } from './buttons/action-button.mjs';
import { CopyValue } from './buttons/copy-value.mjs';
import { Notice } from './notice.mjs';
import { DataTable } from './ui/data-table.mjs';
import { Time } from './ui/time.mjs';

/** @import { Markup } from '../types.d.ts' */

/**
 * @typedef {object} SystemPackagesProps
 * @property {string} nodeName - The node's name
 * @property {any} system - The node's report of its system packages:
 * `helper`, `packages`, `lastRun` and `install`, the command that installs
 * the helper there
 * @property {string | null} [pending] - Why Apply waits, when an update is
 * pending on the node
 * @property {() => Promise<unknown>} [onApply] - Asks for the upgrade
 */

/**
 * Why Apply is not offered, and what to do instead, by the helper's state.
 *
 * @param {{ helper: string, install?: string }} props - The helper's state
 * and the command that installs it on the node
 * @returns {Markup} The notice, or nothing when it is installed
 */
const HelperNotice = ({ helper, install }) => {
  if (helper === 'installed') {
    return null;
  }

  if (helper === 'unsupported') {
    return html`<p class="muted small">
      Vespiary upgrades system packages itself only on apt systems outside a
      container. Run the commands above instead.
    </p>`;
  }

  const mismatch = helper === 'mismatch';

  return html`<${Notice}
    title=${mismatch ? 'The helper is installed for another user or data folder' : 'Vespiary can apply these itself'}
  >
    <p class="small">
      ${mismatch ? 'Install it again for this daemon. Run this once as root on the node. After that, each upgrade only needs an approval:' : 'Run this once as root on the node. After that, each upgrade only needs an approval:'}
    </p>
    <div class="copy-command">
      <${CopyValue} value=${install ?? INSTALL_HELPER} label="Copy command" />
    </div>
  <//>`;
};

/**
 * What the helper did last time: what it upgraded, or why it failed.
 *
 * @param {{ run: any }} props - The helper's last run
 * @returns {Markup} The notice
 */
const LastRun = ({ run }) => {
  /** @type {any[]} */
  const changed = run.packages.filter(
    (/** @type {any} */ entry) => entry.from !== entry.to
  );
  const none = run.ok ? 'nothing needed an upgrade' : 'nothing was upgraded';
  const text =
    changed.length > 0
      ? changed
          .map(entry => `${entry.name} ${entry.from} → ${entry.to}`)
          .join(', ')
      : none;

  return html`<${Notice}
    tone=${run.ok ? 'ok' : 'danger'}
    title=${`Last system upgrade ${run.ok ? 'done' : 'failed'}`}
  >
    (<${Time} at=${run.finishedAt} />): ${text}
    ${run.error ? html`<p class="small prose">${run.error}</p>` : null}
  <//>`;
};

/**
 * A node's system packages that apt has newer versions of, among those
 * Vespiary may upgrade, with Apply when root installed the helper there, and
 * how the helper's last run went.
 *
 * @param {SystemPackagesProps} props - The node, its report and the action
 * @returns {Markup} The section, or nothing when there is nothing to show
 */
export const SystemPackages = ({ nodeName, system, pending, onApply }) => {
  /** @type {any[]} */
  const packages = system?.packages ?? [];
  const run = system?.lastRun ?? null;

  if (!system || (packages.length === 0 && !run)) {
    return null;
  }

  return html`<div class="stack">
    <h3>System packages</h3>
    ${
      packages.length > 0
        ? html`<${DataTable}
              caption=${`System packages Vespiary can upgrade on ${nodeName}`}
              class="table-wrap"
              columns=${['Package', 'Installed', 'Candidate']}
            >
              ${packages.map(
                entry =>
                  html`<tr key=${entry.name}>
                    <th scope="row">${entry.name}</th>
                    <td><code>${entry.installed}</code></td>
                    <td><code>${entry.candidate}</code></td>
                  </tr>`
              )}
            <//>
            ${
              system.helper === 'installed' && onApply
                ? html`<div class="row">
                    <${ActionButton}
                      class="primary"
                      disabled=${Boolean(pending)}
                      onClick=${onApply}
                      >Apply<//
                    >
                    <span class="muted small"
                      >${pending ? `${pending}.` : 'Each run needs an approval. Once approved, the node stops taking jobs until apt is done.'}</span
                    >
                  </div>`
                : html`<${HelperNotice}
                    helper=${system.helper}
                    install=${system.install}
                  />`
            }`
        : null
    }
    ${run ? html`<${LastRun} run=${run} />` : null}
  </div>`;
};
