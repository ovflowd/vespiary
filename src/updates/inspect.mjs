import { AGENT_TARGETS, SYSTEM_TOOLS } from '#updates/constants.mjs';
import { agentItem } from '#updates/inspect-agent.mjs';
import { vespiaryItem } from '#updates/inspect-vespiary.mjs';
import { updateDocs } from '#updates/ownership.mjs';
import { findPackageManager, inContainer } from '#updates/system.mjs';
import { systemItem } from '#updates/tools.mjs';

export {
  agentInstall,
  agentItem,
  providerEnv,
} from '#updates/inspect-agent.mjs';
export {
  packageJson,
  prereleaseNote,
  releaseCommand,
  releaseIssue,
  vespiaryInstall,
  vespiaryItem,
  vespiaryLatestFor,
} from '#updates/inspect-vespiary.mjs';
export { allWritable, npmInstall, npmPrefixOf } from '#updates/npm-install.mjs';

/** @import { ScanContext, UpdateItem } from './types.d.ts' */

/**
 * Everything this node can report: the agent CLIs, the system tools and
 * Vespiary. Latest versions come from the cache unless they are stale or
 * `force` is set.
 *
 * @param {ScanContext} scan - The system, settings, cache, time and force
 * @returns {Promise<UpdateItem[]>} The items
 */
export const inspectNode = async scan => {
  const container = await inContainer(scan.deps);
  const found = await findPackageManager(scan.deps);
  const manager = container ? null : found;
  /** @type {UpdateItem[]} */
  const items = [];

  for (const name of AGENT_TARGETS) {
    const item = await agentItem(scan, name, container, manager);

    items.push(item);
  }

  for (const tool of SYSTEM_TOOLS) {
    const item = await systemItem(scan, tool, { container, manager });

    if (item) {
      items.push(item);
    }
  }

  const self = await vespiaryItem(scan, { container, manager });

  items.push(self);

  for (const item of items) {
    if (!item.applicable && !item.command) {
      item.docsUrl = updateDocs(item.id);
      item.note ??= 'Vespiary could not identify the installation method.';
    }
  }
  return items;
};
