/** @import { TestServices } from '#test/types.d.ts' */
/** @import { FakeJob, FakeRun } from '#test/fake-actions.mjs' */
/** @import { Context } from '#git/ci/types.d.ts' */

import { hostDeps } from '#git/host-deps.mjs';
import { notifications } from '#services/notifications.mjs';

import { fakeActions } from './fake-actions.mjs';
import { createTestServices } from './services.mjs';

export const CI_SECRET = 'test-account-credential';

/** @param {number} n - Commit number
 * @returns {string} */
export const sha = n => n.toString(16).padStart(40, '0');
/** @param {string} name
 * @returns {FakeJob} */
export const green = name => ({ name });

/** A project on GitHub whose CI can be told what to say.
 * @param {TestServices} t - Services
 * @param {Record<string,Record<string,unknown>>} [providerOverrides] - Its settings
 * @returns {Promise<{project:string,state:ReturnType<typeof fakeActions>['state'],ctx:Context}>}
 * Its id, what GitHub holds, and the daemon that watches it */
async function connect(t, providerOverrides) {
  const { git, projects } = t.services;
  await git.createAccount({
    label: 'ci',
    host: 'github.com',
    hostType: 'github',
    method: 'token',
    secret: CI_SECRET,
    isDefault: true,
  });
  const { id } = await projects.create({
    name: 'demo',
    sourceKind: 'git',
    source: 'https://github.com/acme/demo.git',
    defaultBranch: 'main',
    providerOverrides,
  });
  const { fetch, state } = fakeActions();
  const ctx = { services: t.services, host: hostDeps(t, { fetch }) };
  return { project: id, state, ctx };
}

/** @param {'sqlite'|'postgres'} driver - Database
 * @param {Record<string,Record<string,unknown>>} [providerOverrides] - Settings of the project
 * @returns {Promise<Awaited<ReturnType<typeof connect>> & {t:TestServices,push:(id:number,jobs:FakeJob[],run?:Partial<FakeRun>)=>FakeRun,inbox:()=>Promise<Awaited<ReturnType<typeof notifications>>['items']>}>}
 * The watched project, how to add a run to it and what its people are told */
export async function ciLab(driver, providerOverrides) {
  const t = await createTestServices({ driver });
  const watched = await connect(t, providerOverrides);
  const { state, project } = watched;
  return {
    ...watched,
    t,
    /** Add a run, which is of the branch's new tip unless it names a commit.
     * @param {number} id - Its number, also of the commit
     * @param {FakeJob[]} jobs - Its jobs
     * @param {Partial<FakeRun>} [run] - What else is known
     * @returns {FakeRun} The run */
    push: (id, jobs, run = {}) => {
      const failed = jobs.some(job => job.conclusion === 'failure');
      const added = {
        id,
        name: 'Build',
        sha: sha(id),
        conclusion: failed ? 'failure' : 'success',
        jobs,
        ...run,
      };
      state.runs.push(added);
      if (!run.sha && added.event === undefined) {
        state.tips[run.branch ?? 'main'] = added.sha;
      }
      return added;
    },
    inbox: async () => {
      const page = await notifications(
        t.services,
        { admin: false, owner: 'member', projectIds: [project] },
        t.clock.now(),
        { cursor: 0, limit: 100 }
      );
      return page.items;
    },
  };
}
