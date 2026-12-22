import { useLayoutEffect, useState } from 'preact/hooks';

import { ActionButton } from '../../components/buttons.mjs';
import {
  DraftFieldScope,
  DraftStatus,
} from '../../components/draft-status.mjs';
import { FormActions, SelectField } from '../../components/fields.mjs';
import { GitPolicy } from '../../components/git-policy.mjs';
import {
  PolicyField,
  PolicyGroups,
  replacePolicyLists,
} from '../../components/policy-fields.mjs';
import { SettingsCard } from '../../components/settings-card.mjs';
import { SkeletonCard } from '../../components/skeleton.mjs';
import { Card, ErrorNotice } from '../../components/ui.mjs';
import { api } from '../../lib/api.mjs';
import { useResource } from '../../lib/hooks.mjs';
import { html } from '../../lib/html.mjs';
import { policyIssues } from '../../lib/policy-draft.mjs';
import { toast } from '../../lib/toast.mjs';
import {
  saveProjectFields,
  useProjectDraft,
} from '../projects/project-draft.mjs';

/** @import {DraftForm} from '../../components/draft-status.mjs' */
/** @import {Patch} from '../../lib/policy-draft.mjs' */

const queueGroups = {
  Enrollment: ['baseBranches', 'queueReviewedWork', 'staleDays'],
  Approval: ['approvalMode', 'approvalHours'],
  Safety: [
    'requireSignature',
    'allowBaselineFailures',
    'waitForRequiredCI',
    'pauseOnRedBase',
  ],
  Landing: [
    'mergeMethod',
    'preparationConcurrency',
    'batchSize',
    'batchWaitSeconds',
    'speculativeGroupSize',
    'requeueOnMovedBase',
    'maxRetries',
    'queueFixOnFailure',
  ],
  Conflicts: [
    'conflicts',
    'regenerate',
    'repairModels',
    'maxRepairAttempts',
    'requireLightweightReview',
    'autoLandAfterRepair',
  ],
  Checks: ['checks', 'gateRepairAttempts'],
};

/** @typedef {{project:any,patch:Patch,edit:(patch:Patch)=>void,onInvalid:(invalid:boolean)=>void,draftForm?:DraftForm}} QueueProps */

/**
 * Resolve the queue in the same order as the server, including legacy projects.
 * @param {QueueProps & {schema:any,defaults:Patch}} props - Project queue and global settings
 */
export const ProjectPolicy = ({
  project,
  patch,
  edit,
  onInvalid,
  schema,
  defaults,
  draftForm,
}) => {
  const land = project.providerOverrides?.land;
  const legacy = land ? { queueReviewedWork: true, ...land } : undefined;
  const inherited = { ...defaults, ...legacy };
  const issues = policyIssues(schema, patch);
  const invalid = issues.length > 0;
  useLayoutEffect(() => onInvalid(invalid), [invalid]);
  const policy = {
    section: 'mergeQueue',
    schema,
    defaults: inherited,
    patch,
    edit,
    issues,
    legacy,
  };
  const enabled = patch.enabled ?? inherited.enabled;
  const scope = draftForm ? { form: draftForm, path: 'mergeQueue' } : null;
  return html`<${DraftFieldScope.Provider} value=${scope}
    ><${SettingsCard}
      title="Merge queue"
      count=${Object.keys(patch).length}
      clear=${() => replacePolicyLists(draftForm, ['mergeQueue'], () => edit({}))}
      dimmed=${!enabled}
      description=${enabled ? `Review and land changes for ${project.name}.` : 'Queue off. You can still prepare settings before enabling it.'}
      master=${html`<${PolicyField} ...${policy} path="enabled" />`}
    >
      <${PolicyGroups} ...${policy} groups=${queueGroups} /> <//
  ><//>`;
};

/**
 * Share a schema request between both cards in the project editor.
 * @param {QueueProps & {git?:{value:string,onInput:(text:string)=>void,onInvalid:(invalid:boolean)=>void}}} props - Optional Git editor and queue
 */
export function ProjectPolicies({ git, ...queue }) {
  const showQueue = queue.project.sourceKind === 'git';
  const settings = useResource(async signal => {
    const [schema, merge, policy] = await Promise.all([
      api.get('/settings/schema', { signal }),
      showQueue && api.get('/settings/mergeQueue', { signal }),
      git && api.get('/settings/gitPolicy', { signal }),
    ]);
    return { schema: schema.sections, merge, policy };
  }, []);
  if (!settings.data) {
    return html`<${ErrorNotice}
      error=${settings.error}
      retry=${settings.reload}
    />`;
  }
  const { schema, merge, policy } = settings.data;
  return html`
    ${showQueue && html`<${ProjectPolicy} ...${queue} schema=${schema.mergeQueue} defaults=${merge.value} />`}
    ${git && html`<${GitPolicy} ...${git} draftForm=${queue.draftForm} project=${queue.project.id} schema=${schema.gitPolicy} defaults=${policy.value} />`}
  `;
}

/** Select a Git project without editing the global draft. */
export function MergeProjects() {
  const projects = useResource(signal => api.get('/projects', { signal }), []);
  const [id, select] = useState('');
  const [invalid, setInvalid] = useState(false);
  const options = /** @type {any[]} */ (projects.data?.projects ?? []).filter(
    p => p.sourceKind === 'git'
  );
  const project = options.find(p => p.id === id);
  const draft = useProjectDraft(project, '', ['mergeQueue']);
  /** @param {string} next - Selected project */
  const choose = next => {
    select(next);
    setInvalid(false);
  };
  /** Save just the project policy. */
  const save = async () => {
    const saved = await saveProjectFields(draft, project);
    if (saved) {
      await projects.reload();
      toast('Merge queue overrides saved.', 'ok');
    }
  };
  if (projects.loading) {
    return html`<${SkeletonCard} label="Loading project overrides" />`;
  }
  return html`<${Card} title="Project overrides">
    <div class="stack">
      <${ErrorNotice} error=${projects.error} />
      <${SelectField}
        label="Git project"
        value=${id}
        onChange=${choose}
        options=${[{ value: '', label: 'Choose a project' }, ...options.map(p => ({ value: p.id, label: p.name }))]}
      />
      ${
        project &&
        html`<${ProjectPolicies}
            onInvalid=${setInvalid}
            key=${id}
            project=${project}
            patch=${draft.values.mergeQueue ?? {}}
            edit=${draft.set('mergeQueue')}
            draftForm=${draft}
          />
          <${DraftStatus} form=${draft} />
          <${FormActions}>
            <${ActionButton}
              disabled=${invalid || draft.busy || !draft.dirty}
              onClick=${save}
              >Save project overrides<//
            >
          <//>`
      }
    </div>
  <//>`;
}
