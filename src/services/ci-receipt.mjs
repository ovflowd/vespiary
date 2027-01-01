/** What a finished attempt says of its push, taken in on the primary. */
import { branchJob } from '#git/branches/work-target.mjs';
import { replaced, repositoryKey } from '#git/ci/replaced.mjs';

import { published } from './ci.mjs';
import { publicationLineage } from './job-branch.mjs';
import { createKvService } from './kv.mjs';

/** @import { Row } from '#store/types.d.ts' */
/** @import { QueueDeps } from './types.d.ts' */

/** What a finished attempt pushed, and the commit that push replaced. The
 * latter is evidence of this attempt only, so the job keeps none of it.
 * @param {QueueDeps} deps - Primary
 * @param {Row} row - Current lease
 * @param {Record<string,unknown>} metadata - Executor metadata */
export async function publishedJob(deps, row, metadata) {
  const { replacedCommit } = metadata;
  await published(deps, row.project_id, metadata);
  if (replacedCommit) {
    await satelliteUpdate(deps, row, metadata, replacedCommit);
  }
}

/** Bind a satellite's receipt to its leased job, source and assigned branch.
 * @param {QueueDeps} deps - Primary
 * @param {Row} row - Locked lease
 * @param {Record<string,unknown>} metadata - This attempt's evidence
 * @param {unknown} previous - Advertised SHA */
async function satelliteUpdate(deps, row, metadata, previous) {
  const { branch } = row;
  const { mergeSource, mergeBranch, commit, pushed } = metadata;
  const owner = branch && branchJob(branch);
  if (
    row.mode !== 'rw' ||
    !owner ||
    branch !== mergeBranch ||
    pushed !== true ||
    typeof previous !== 'string' ||
    typeof commit !== 'string' ||
    previous === commit ||
    !/^[a-f0-9]{40}$/.test(commit)
  ) {
    return;
  }
  const project = await deps.projects.get(row.project_id, { idOnly: true });
  if (
    project.sourceKind !== 'git' ||
    repositoryKey(project.source) !== mergeSource
  ) {
    return;
  }
  const lineage = await publicationLineage(deps, project.id, [row.id]);
  if (lineage.includes(owner)) {
    await replaced(createKvService(deps), project, branch, previous);
  }
}
