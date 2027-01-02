import { conflict } from '#core/errors.mjs';
import { scrubText } from '#core/scrub.mjs';
import { onOneLine, showUnseen } from '#core/text.mjs';
import { assertIssueWrites } from '#services/issues/writes.mjs';
import { assertFresh } from '#services/tasks/write.mjs';

import { deliverIssue, withIssueHost } from './followup-issue.mjs';
import { resolveProject } from './grant.mjs';
import { expectOk, hostRequest } from './http.mjs';
import { digest } from './queue/policy.mjs';

/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import {Project} from '#services/types.d.ts' */
/** @import {TaskWriter} from '#services/tasks/types.d.ts' */
/** @import {Destination} from './followup-issue.mjs' */

const CLAIMS = 'task.issue';

/**
 * @param {Destination} dest - Repository
 * @returns {Promise<string>} Current visibility from the host
 */
async function visibilityOf({ url, fetch, token, github }) {
  const response = await hostRequest(fetch, url, {
    token,
    verifyEndpoint: true,
  });
  expectOk(response, 'Read repository visibility');
  const { visibility, private: restricted } = response.body ?? {};
  if (['public', 'private', 'internal'].includes(visibility)) {
    return String(visibility);
  }
  if (github && typeof restricted === 'boolean') {
    return restricted ? 'private' : 'public';
  }
  throw conflict('Cannot determine repository visibility');
}

/**
 * @param {ModuleContext} ctx - Daemon
 * @param {Project} project - Project of the preview
 * @param {{id:string, revision:number}} task - Confirmed task
 * @param {string} target - Repository and account identity
 * @returns {Promise<boolean>} Whether this caller may send the issue
 */
async function claim({ services }, project, task, target) {
  const { id } = task;
  const { kv } = services;
  return kv.transaction(async () => {
    const current = await services.projects.get(project.id, { idOnly: true });
    assertIssueWrites(current);
    if (current.source !== project.source) {
      throw conflict('The repository changed. Preview the issue again.');
    }
    const latest = await services.tasks.find(id, { lock: true });
    assertFresh(latest, task.revision);
    const prior = await kv.get(CLAIMS, id);
    if (prior && prior !== target) {
      throw conflict(
        'An issue was already requested for another repository or account'
      );
    }
    return kv.compareAndSet(CLAIMS, id, undefined, target);
  });
}

/**
 * Bind confirmation to the words, repository, account and visibility. Keep
 * the claim even after linking so removing the link cannot repeat the POST.
 * @param {ModuleContext} ctx - Daemon
 * @param {Project} project - Authorized project
 * @param {{id:string,writer:TaskWriter,confirmation?:string}} request - Task and decision
 * @returns {Promise<{preview:{title:string,body:string,repository:string,visibility:string,digest:string}} | {url:string}>} Draft or published issue
 */
export async function taskIssue(ctx, project, { id, writer, confirmation }) {
  assertIssueWrites(project);
  const { services } = ctx;
  const task = await services.tasks.find(id);
  if (task.issue || task.projectId !== project.id) {
    throw conflict('This task already has an issue');
  }
  const { repo, account } = await resolveProject(services, project);
  if (
    !repo ||
    !account ||
    repo.host !== account.host ||
    !['github', 'gitlab'].includes(account.hostType)
  ) {
    throw conflict('Connect a GitHub or GitLab account for this repository');
  }
  const marker = `<!-- vespiary-task:${id} -->`;
  return withIssueHost(ctx, { repo, account, marker }, async dest => {
    const visibility = await visibilityOf(dest);
    const mask = await services.secrets.masker();
    const text = showUnseen(scrubText(mask(task.body), Infinity))
      .replaceAll(/\r\n?/g, '\n')
      .replaceAll('\t', '    ');
    const draft = {
      title: onOneLine(scrubText(mask(task.title), Infinity)),
      body: `${text}\n\n${marker}`,
      repository: dest.web,
      visibility,
    };
    const target = digest(
      JSON.stringify([dest.url, account.id, project.source])
    );
    const fingerprint = digest(JSON.stringify([target, task.revision, draft]));
    if (!confirmation) {
      return { preview: { ...draft, digest: fingerprint } };
    }
    if (fingerprint !== confirmation) {
      throw conflict(
        'The task or repository changed. Preview the issue again.'
      );
    }

    const create = await claim(ctx, project, task, target);
    const url = await deliverIssue(dest, draft, {
      create,
      /** Allow another attempt only on a definite rejection. */
      async reject() {
        await services.kv.compareAndSet(CLAIMS, id, target, undefined);
      },
    });
    await services.tasks.update(
      { id, input: { revision: task.revision, issue: url } },
      writer
    );
    return { url };
  });
}
