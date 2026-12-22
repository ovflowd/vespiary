/** A hunk worker receives no source checkout or Git grant.
 * @param {string} root - Attempt scratch */
export function repairWorkspace(root) {
  return {
    workspace: {
      root,
      cwd: root,
      isGit: false,
      remote: false,
      repoDir: null,
      commonDir: null,
      gitDir: null,
      branch: null,
      baseCommit: null,
      created: false,
    },
    grant: {
      identity: null,
      signing: null,
      transport: null,
      tools: null,
      notes: [],
    },
  };
}
