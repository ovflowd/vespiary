/** @import {Workspace} from './types.d.ts' */
/**
 * Jobs without a Git checkout run directly in the given folder.
 *
 * @param {string} folder - The project's folder
 * @param {string|null} repoDir - Repository directory, absent for hunk repair
 * @returns {Workspace} The workspace
 */
export const plainWorkspace = (folder, repoDir) => ({
  cwd: folder,
  root: folder,
  isGit: false,
  remote: false,
  repoDir,
  commonDir: null,
  gitDir: null,
  branch: null,
  baseCommit: null,
  created: false,
});
/** A hunk worker receives no source checkout or Git grant.
 * @param {string} root - Attempt scratch
 * @returns {{ workspace: Workspace; grant: { identity: null; signing: null; transport: null; tools: null; notes: never[]; }; }}
 * An isolated scratch workspace with an empty Git grant.
 */
export function repairWorkspace(root) {
  return {
    workspace: plainWorkspace(root, null),
    grant: {
      identity: null,
      signing: null,
      transport: null,
      tools: null,
      notes: [],
    },
  };
}
