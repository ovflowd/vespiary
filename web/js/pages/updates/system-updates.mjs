import { confirmAction } from '../../components/dialog.mjs';
import { SystemPackages } from '../../components/system-packages.mjs';
import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { toast } from '../../lib/toast.mjs';
import { SYSTEM_PACKAGES_TARGET } from '../../lib/updates.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * Asks for an upgrade of a node's system packages after the owner typed the
 * target. It waits for an approval, then the node drains, waits for its jobs
 * and runs apt through the root helper.
 *
 * @param {any} node - The node row of GET /updates
 * @returns {Promise<boolean>} False when the owner backed out
 */
const requestSystemUpgrade = async node => {
  /** @type {any[]} */
  const packages = node.report.system.packages;
  const ok = await confirmAction({
    title: `Upgrade system packages on ${node.name}?`,
    body: `This files an approval to upgrade ${packages.map(entry => entry.name).join(', ')}. Once it is approved, ${node.name} stops taking new jobs, waits for its running jobs to finish, upgrades the packages with apt and takes jobs again.`,
    confirmLabel: 'Ask for approval',
    danger: true,
    typed: SYSTEM_PACKAGES_TARGET,
  });
  if (!ok) {
    return false;
  }

  const result = await api.post('/updates/apply', {
    node: node.id,
    target: SYSTEM_PACKAGES_TARGET,
    mode: 'after-drain',
    confirm: SYSTEM_PACKAGES_TARGET,
  });
  toast(
    `Approve ${result.request.approval.ref} on Approvals to upgrade ${node.name}.`,
    'ok'
  );

  return true;
};

/**
 * A node's system packages on the Updates page, with Apply when its root
 * helper is installed. The helper's last run is left to the last update's
 * notice when that is the same run.
 *
 * @param {{ node: any, reload: () => Promise<void> }} props - The node row of
 * GET /updates, and a reload
 * @returns {Markup} The section, or nothing
 */
export const SystemSection = ({ node, reload }) => {
  const system = node.report?.system;
  if (!system) {
    return null;
  }

  const shown = system.lastRun?.id === node.report.last?.requestId;
  /** Asks for the upgrade and reloads once it is filed. */
  const apply = async () => {
    const done = await requestSystemUpgrade(node);
    if (done) {
      await reload();
    }
  };

  return html`<${SystemPackages}
    nodeName=${node.name}
    system=${shown ? { ...system, lastRun: null } : system}
    pending=${node.request ? 'An update is already pending on this node' : null}
    onApply=${apply}
  />`;
};
