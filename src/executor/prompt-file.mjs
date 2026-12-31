import { writeFileAtomic } from '#core/atomic-write.mjs';

import { promptText } from './prompt.mjs';

/** @import { Project } from '#services/types.d.ts' */
/**
 * @import {
 *   ExecutorRuntime,
 *   GpuGrant,
 *   TrackedJob,
 *   Workspace,
 * } from './types.d.ts'
 */

/** @param {ExecutorRuntime} runtime - Worker
 * @param {TrackedJob} item - Active job
 * @param {{scratch:string,project:Project,workspace:Workspace,commits:boolean,checks:string[][],advisory:string[][],gpu:GpuGrant|null|undefined}} input - Prompt context */
export async function writePrompt(
  runtime,
  item,
  { scratch, project, workspace, commits, checks, advisory, gpu }
) {
  const files = runtime.paths.job(item.id);
  const { memories } = runtime.ctx.services;
  let { context = '', suggestionScope } = item.state.job.agent ?? {};
  if (!item.state.job.agent) {
    context = await memories.context(item.state.job);
    suggestionScope = await memories.suggestionScope(item.state.job);
  }
  let issueData = item.state.job.agent?.issueData;
  if (!item.state.job.agent && item.state.job.links?.issues.length) {
    try {
      issueData = await runtime.ctx.services.issues.context(
        item.state.job,
        project
      );
    } catch {
      runtime.log.warn({ jobId: item.id }, 'Could not load issue context');
    }
  }
  const prompt = promptText(runtime.paths, {
    scratch,
    job: { ...item.state.job, prompt: context + item.state.job.prompt },
    project,
    workspace,
    push: item.state.push,
    commits,
    isolated: runtime.isolated,
    checks,
    optional: item.state.job.jobSteps?.steps,
    advisory,
    gpu,
    issueData,
    suggestionScope,
  });
  await writeFileAtomic(
    files.prompt,
    prompt,
    runtime.isolated ? { mode: 0o640 } : {}
  );
}
