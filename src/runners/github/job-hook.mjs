import { CI_UNIT } from '#runners/github/constants.mjs';
import { runnerLayout } from '#runners/manifest.mjs';

/** @import { RunnerManifest } from '#runners/types.d.ts' */

/**
 * A job hook (`ACTIONS_RUNNER_HOOK_JOB_STARTED` or `_COMPLETED`): writes
 * one small JSON file with the job's repository, workflow and run for the
 * daemon. It runs as the slot user with the job's environment, so the daemon
 * treats what it writes as untrusted. It never fails the job.
 *
 * @param {RunnerManifest} manifest - The install
 * @param {'started' | 'completed'} phase - Which hook
 * @returns {string} The script
 */
export const renderJobHook = (manifest, phase) => {
  const layout = runnerLayout(manifest);

  return `#!/bin/bash
# job-${phase}: a GitHub Actions job hook of ${CI_UNIT}@.service, as the slot user. Written by \`vespiary install runners\`.
set -u
dir=\${VESPIARY_CI_EVENTS:-}
[[ $dir =~ ^${layout.ciDir}/events/[0-9]+$ ]] || exit 0
clean() {
  printf '%s' "\${1:-}" | tr -cd 'A-Za-z0-9._/ :()-' | cut -c1-200
}
umask 027
printf '{"phase":"${phase}","at":%s,"repo":"%s","workflow":"%s","runId":"%s","jobId":"%s","attempt":"%s"}\\n' \\
  "$(date +%s)" "$(clean "\${GITHUB_REPOSITORY:-}")" "$(clean "\${GITHUB_WORKFLOW:-}")" "$(clean "\${GITHUB_RUN_ID:-}")" \\
  "$(clean "\${GITHUB_JOB:-}")" "$(clean "\${GITHUB_RUN_ATTEMPT:-}")" >"$dir/$(date +%s%N)-${phase}.json" 2>/dev/null || true
exit 0
`;
};
