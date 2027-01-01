// What a job and a live check share: why a run cannot use the adapter, and the
// command line that puts the bridge before the CLI's own.

import { CLI_ENTRY } from '#core/shell.mjs';
import { compareVersions } from '#updates/versions.mjs';

import { ADAPTER_MIN_CLI } from './constants.mjs';

/** @import { Invocation } from '../types.d.ts' */

/**
 * @param {{ entry: string | null, version: string, extraArgs: string[] }} node
 * - The installed adapter, the CLI's version and the configured arguments
 * @returns {string | null} Why a run cannot use the adapter, or null
 */
export const adapterProblem = ({ entry, version, extraArgs }) => {
  if (!entry) {
    return 'this node has no pinned adapter (vespiary install acp claude)';
  }
  if (compareVersions(version, ADAPTER_MIN_CLI) < 0) {
    return `Claude Code ${version} is older than ${ADAPTER_MIN_CLI}`;
  }
  if (extraArgs.length) {
    return 'providers.claude.extraArgs has no form in ACP';
  }

  return null;
};

/**
 * @param {string} adapter - The adapter's entry point
 * @param {Invocation} run - The CLI's invocation
 * @returns {Invocation} The same, with the bridge standing in for the CLI
 */
export const throughAcp = (adapter, run) => ({
  ...run,
  command: process.execPath,
  args: [CLI_ENTRY, 'acp-run', adapter, run.command, ...run.args],
});
