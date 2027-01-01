import { api } from '../../lib/api.mjs';
import { cpuBody, cpuDraft } from '../../lib/job-cpu.mjs';
import {
  gitHostOf,
  isFileProject,
  syncBody,
  syncDraft,
} from '../../lib/project-sources.mjs';
import { isAdmin } from '../../lib/rights.mjs';
import { draftFields, useDraftForm } from '../../lib/use-draft-form.mjs';
import { accountOnHost, saveAccount } from './project-git.mjs';
import { gitChoices, hasUnstoredToken } from './project-tokens.mjs';

/** @import { Values } from '../../lib/draft-store.mjs' */

/** @import { ProjectGit } from './project-git.mjs' */

/**
 * @param {string} text - Owner's comma-separated list
 * @returns {string[] | undefined} Omit the setting when cleared
 */
const parsePatterns = text =>
  text.trim() ? text.split(',').map(name => name.trim()) : undefined;

/**
 * An empty policy where there was none says nothing, and the server counts it
 * as a change that only an owner may make.
 *
 * @param {any} project - Saved project
 * @param {any} overrides - The overrides to send
 * @returns {boolean} Whether they hold such a policy
 */
const addsEmptyPolicy = (project, overrides) =>
  Boolean(overrides?.gitPolicy) &&
  !project.providerOverrides?.gitPolicy &&
  !Object.keys(overrides.gitPolicy).length;

const OVERRIDES = [
  'preferences',
  'cpuCores',
  'checkCores',
  'cpuAffinity',
  'policy',
  'mergeQueue',
  'rules',
  'jobBranchPatterns',
];

/** @param {any} project - Saved project
 * @param {Record<string, any>} patch - Changed fields
 * @param {Record<string, any>} values - Captured form
 * @returns {Record<string, unknown>} The fields to send in the update request
 */
const patchBody = (project, patch, values) => {
  const result = Object.fromEntries(
    Object.entries(patch).filter(([key]) =>
      [
        'source',
        'defaultBranch',
        'setupCommand',
        'pushBranches',
        'labels',
      ].includes(key)
    )
  );
  for (const key of ['defaultBranch', 'setupCommand']) {
    if (key in result) {
      result[key] = result[key].trim() || null;
    }
  }
  if ('source' in result) {
    result.source = result.source.trim();
  }
  if (
    isFileProject(project) &&
    Object.keys(syncDraft(project.sync)).some(key => key in patch)
  ) {
    result.sync = syncBody(values);
  }
  if (OVERRIDES.some(key => key in patch)) {
    result.providerOverrides = {
      ...values.preferences,
      ...cpuBody(values),
      rules: values.rules,
      jobBranchPatterns:
        'jobBranchPatterns' in patch
          ? parsePatterns(values.jobBranchPatterns)
          : project.providerOverrides.jobBranchPatterns,
      gitPolicy: JSON.parse(values.policy),
      mergeQueue: values.mergeQueue,
    };
  }
  const versioned = project.version && project.revision === undefined;
  if (versioned) {
    result.expectedVersion = project.version;
  }
  if (
    (versioned || !isAdmin()) &&
    addsEmptyPolicy(project, result.providerOverrides)
  ) {
    delete result.providerOverrides.gitPolicy;
  }
  return result;
};

/** @param {any} project - Saved project
 * @param {string} account - Selected account
 * @returns {Values} Values for editing the project and its source
 */
const projectDraft = (project, account) => ({
  account,
  preferences: Object.fromEntries(
    Object.entries(project.providerOverrides ?? {}).filter(
      ([key]) =>
        ![
          'cpu',
          'gitPolicy',
          'mergeQueue',
          'rules',
          'jobBranchPatterns',
        ].includes(key)
    )
  ),
  ...cpuDraft(project.providerOverrides?.cpu),
  rules: project.providerOverrides?.rules,
  orchestratorApproves: project.orchestratorApproval?.own ?? null,
  jobBranchPatterns:
    project.providerOverrides?.jobBranchPatterns?.join(', ') ?? '',
  mergeQueue: project.providerOverrides?.mergeQueue,
  pushBranches: project.pushBranches,
  labels: project.labels,
  source: project.source,
  policy: JSON.stringify(project.providerOverrides?.gitPolicy ?? {}, null, 2),
  defaultBranch: project.defaultBranch ?? '',
  setupCommand: project.setupCommand ?? '',
  ...syncDraft(project.sync),
});

/** @param {any} project - Saved project
 * @param {string} account - Current Git mapping
 * @param {string[]} [only] - Fields shown in this view
 * @returns {ReturnType<typeof useDraftForm>} The editable project draft and its
 * lifecycle controls
 */
export function useProjectDraft(project, account, only) {
  const values = project ? projectDraft(project, account) : {};
  return useDraftForm({
    key: 'project',
    only,
    entityId: project?.id,
    serverValue: values,
    revision: project?.revision ?? project?.version,
    fields: draftFields(values, [
      'source',
      'setupCommand',
      'policy',
      'mergeQueue',
      'rules',
    ]),
  });
}

/** The switch is a write of its own, which leaves the revision as it is. One
 * that may let work land goes after the rest of the form, so it does not apply
 * where that is refused or before what tightens it.
 * @param {string} id - The project
 * @param {Record<string,any>} patch - Changed fields
 * @param {() => Promise<any>} update - Saves the rest
 * @param {{orchestratorApproval?:unknown,updated?:any}} seen - Takes what each
 * write stored, for when a later one fails
 * @returns {Promise<any>} The project as it is then */
async function withSwitch(id, patch, update, seen) {
  const on = patch.orchestratorApproves;
  /** @returns {Promise<any>} The project with the switch set */
  const put = () =>
    api.put(`/projects/${encodeURIComponent(id)}/orchestrator-approval`, {
      on,
    });
  if (on === false) {
    const off = await put();
    seen.orchestratorApproval = off.orchestratorApproval;
  }
  const updated = await update();
  seen.updated = updated;
  if (on === true || on === null) {
    const switched = await put();
    return switched;
  }
  return updated;
}

/** @param {ReturnType<typeof useProjectDraft>} form - Project draft
 * @param {any} project - Stored project
 * @param {string[]} [only] - Fields owned by the action
 * @param {(project:any)=>void} [onPatched] - Refresh project list
 * @returns {Promise<boolean>} Whether the selected fields were saved
 */
export async function saveProjectFields(form, project, only, onPatched) {
  /** @type {{orchestratorApproval?:unknown,updated?:any}} */
  const seen = { orchestratorApproval: project.orchestratorApproval };
  try {
    const result = await form.save(
      async ({ patch, revision }) => {
        /** @returns {Promise<any>} The project with the rest saved */
        const update = () =>
          api.patch(
            `/projects/${encodeURIComponent(project.id)}`,
            patchBody(
              typeof revision === 'string'
                ? { ...project, version: revision }
                : project,
              patch,
              { ...form.latest(), ...patch }
            ),
            {
              headers:
                typeof revision !== 'number'
                  ? undefined
                  : { 'if-match': String(revision) },
            }
          );
        const current = await withSwitch(project.id, patch, update, seen);
        onPatched?.(current);
        return {
          value: projectDraft(current, form.serverValue.account),
          revision: current.revision ?? current.version,
        };
      },
      { only }
    );

    return result;
  } catch (error) {
    const current =
      /** @type {any} */ (error)?.details?.current ?? seen.updated;
    if (current?.id) {
      const { orchestratorApproval } = seen;
      form.receive({
        value: projectDraft(
          { orchestratorApproval, ...current },
          form.serverValue.account
        ),
        revision: current.revision ?? current.version,
      });
      if (current === seen.updated) {
        onPatched?.(current);
      }
    }
    throw error;
  }
}

/** @param {ReturnType<typeof useDraftForm>} form - Project draft
 * @param {ProjectGit} git - Loaded mappings and accounts
 * @param {string} projectId - The project, whose own token counts too
 * @returns {string | null | undefined} The account ID to use on the selected
 * source host
 */
function selectedAccount(form, git, projectId) {
  const { source, account } = form.values;
  if (
    source === form.serverValue.source &&
    account === form.serverValue.account
  ) {
    return account;
  }
  const accounts = gitChoices(git.accounts, git.rows.get(projectId));
  return accountOnHost(source, accounts, account);
}

/**
 * @param {ReturnType<typeof useDraftForm>} form - Project draft
 * @param {any} project - Server project
 * @param {ProjectGit} git - Loaded mappings and accounts
 * @returns {string | null} Why nothing may be saved yet
 */
function saveRefusal(form, project, git) {
  if (hasUnstoredToken(form.pending)) {
    return 'A token is typed but not stored. Save it or clear its field, under Project tokens and GitHub Projects.';
  }
  const moved =
    project.sourceKind === 'git' &&
    !git.accountReady &&
    gitHostOf(form.values.source.trim(), true) !==
      gitHostOf(form.serverValue.source, true);

  return moved
    ? 'Load Git accounts and mappings before changing repository hosts.'
    : null;
}

/** @param {ReturnType<typeof useDraftForm>} form - Project draft
 * @param {any} project - Server project
 * @param {{git:ProjectGit,onPatched?:(project:any)=>void}} options - Mapping and project list update
 * @returns {Promise<string[]>} Validation or save errors, with an empty list on
 * success
 */
export async function saveProject(form, project, { git, onPatched }) {
  const refusal = saveRefusal(form, project, git);
  if (refusal) {
    return [refusal];
  }
  const { account: picked } = form.values;
  const ready = project.sourceKind === 'git' && git.accountReady;
  const account = ready ? selectedAccount(form, git, project.id) : picked;
  if (account !== picked) {
    form.set('account')(account);
  }

  let saved;
  try {
    saved = await saveProjectFields(
      form,
      project,
      Object.keys(form.values).filter(key => key !== 'account'),
      onPatched
    );
  } catch (error) {
    return [/** @type {Error} */ (error).message];
  }

  if (
    !ready ||
    form.valueOf('account') !== account ||
    (!saved &&
      (Object.keys(form.pending).length ||
        form.conflicts.some(path => path !== 'account')))
  ) {
    return [];
  }
  try {
    await form.save(
      async () => {
        // A restored edit may already have reached the server.
        if (account !== form.latest().account) {
          await saveAccount(project, git.rows.get(project.id), account);
        }
        return {
          value: { ...form.latest(), account },
          revision: form.latestRevision(),
        };
      },
      { only: ['account'] }
    );
    return [];
  } catch (error) {
    return [
      saved ? 'Project settings saved.' : '',
      'Git mapping failed.',
      /** @type {Error} */ (error).message,
    ].filter(Boolean);
  }
}
