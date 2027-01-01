import { useLayoutEffect, useState } from 'preact/hooks';

import { ActionButton } from '../../components/buttons/action-button.mjs';
import {
  DraftFieldScope,
  DraftStatus,
} from '../../components/draft-status.mjs';
import { FormActions } from '../../components/fields/form-actions.mjs';
import { Locked } from '../../components/fields/form-lock.mjs';
import { SelectField } from '../../components/fields/select-field.mjs';
import { GitPolicy } from '../../components/git-policy.mjs';
import {
  PolicyField,
  PolicyGroups,
  replacePolicyLists,
} from '../../components/policy-fields.mjs';
import { AddButton } from '../../components/schema-fields.mjs';
import { SettingsCard } from '../../components/settings-card.mjs';
import { SkeletonCard } from '../../components/skeleton.mjs';
import { Card } from '../../components/ui/card.mjs';
import { ErrorNotice } from '../../components/ui/error-notice.mjs';
import { api } from '../../lib/api.mjs';
import { FOLDER_QUEUE } from '../../lib/folder-queue.mjs';
import { html } from '../../lib/html.mjs';
import {
  changeSetting,
  commandText,
  missingInstall,
  policyIssues,
} from '../../lib/policy-draft.mjs';
import { useMergeQueue } from '../../lib/queue-resource.mjs';
import { useProjects } from '../../lib/resources.mjs';
import { isAdmin } from '../../lib/rights.mjs';
import { settingName } from '../../lib/setting-names.mjs';
import { HINTS } from '../../lib/settings-labels.mjs';
import { toast } from '../../lib/toast.mjs';
import { useResource } from '../../lib/use-resource.mjs';
import {
  saveProjectFields,
  useProjectDraft,
} from '../projects/project-draft.mjs';
import { GrantControls } from '../queue/grant-controls.mjs';

/** @import { Markup } from '../../types.d.ts' */

/** @import {DraftForm} from '../../components/draft-status.mjs' */
/** @import {Patch} from '../../lib/policy-draft.mjs' */

const queueGroups = {
  Enrollment: ['baseBranches', 'queueReviewedWork', 'staleDays'],
  Cleanup: ['failedRetentionHours', 'historyDays'],
  Approval: ['approvalMode', 'approvalHours', 'requiredChecks'],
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
    'localRepairModel',
    'repairModels',
    'maxRepairAttempts',
    'parkStoppedConflicts',
    'requireLightweightReview',
    'autoLandAfterRepair',
  ],
  Checks: ['checks', 'jobChecks', 'firstFixModel', 'gateRepairAttempts'],
};

const queueColumns = [
  ['Enrollment', 'Approval', 'Safety', 'Checks'],
  ['Landing', 'Conflicts', 'Cleanup'],
];

/** @typedef {{project:any,patch:Patch,edit:(patch:Patch)=>void,onInvalid:(invalid:boolean)=>void,draftForm?:DraftForm}} QueueProps */

/**
 * @param {{command:string[],add:()=>void}} props - Step before the other checks
 * @returns {Markup} The missing install step notice and its add control
 */
const InstallStep = ({ command, add }) => html`
  <div class="settings-line">
    <span class="small">No check installs the packages of this project.</span>
    <${AddButton} onClick=${add}>Add ${commandText(command)}<//>
  </div>
`;

/** @param {{project:any}} props - Project being edited
 * @returns {Markup} Approval controls for the saved policy */
function SavedGrants({ project }) {
  const queues = useMergeQueue();
  const lanes =
    queues.data?.filter(
      lane =>
        lane.project === project.id &&
        ['automatic', 'standing'].includes(lane.approvalMode)
    ) ?? [];
  return html`${lanes.map(lane => html`<div class="stack" key=${lane.key}><strong>Saved rules · ${lane.base}</strong><${GrantControls} lane=${lane} reload=${queues.reload} locked=${!isAdmin()} /></div>`)}`;
}

/**
 * Resolve the queue in the same order as the server, including legacy projects.
 * @param {QueueProps & {schema:any,defaults:Patch}} props - Project queue and global settings
 * @returns {Markup} Merge queue settings fields for one project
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
  const saved = useResource(
    signal =>
      api.get(`/projects/${encodeURIComponent(project.id)}`, { signal }),
    [project.id]
  );
  const checks = patch.checks ?? inherited.checks ?? [];
  const install = missingInstall(saved.data, checks);
  /** Put the install step first, also over inherited checks.
   * @returns {Promise<boolean>} Whether the install step was added to the draft
   */
  const addInstall = () =>
    replacePolicyLists(draftForm, ['mergeQueue.checks'], () =>
      edit(changeSetting(patch, 'checks', [install, ...checks]))
    );
  const policy = {
    section: 'mergeQueue',
    notes: {
      approvalMode: html`<${SavedGrants} project=${project} />`,
      checks:
        install &&
        html`<${InstallStep} command=${install} add=${addInstall} />`,
    },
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
      commands=${[`vespiary merge-queue settings --project ${project.id}`, `vespiary merge-queue settings --project ${project.id} '{"enabled":true}'`]}
      description=${html`${enabled ? `How reviewed work lands in ${project.name}.` : 'The queue is off. You can still prepare its settings.'} What you don’t change follows the <a href="#/settings/mergeQueue">global defaults</a>.`}
      master=${html`<${PolicyField} ...${policy} path="enabled" />`}
    >
      <${PolicyGroups}
        ...${policy}
        groups=${queueGroups}
        columns=${queueColumns}
      /> <//
  ><//>`;
};

/** @typedef {{minApprovals?:number,countOwnApprovals?:boolean,orchestratorApproves?:boolean}} Rules */

/** @type {[boolean, string][]} */
const YES_NO = [
  [true, 'Yes'],
  [false, 'No'],
];

/** One rule of a project: its own value, or that of all projects.
 * @param {{label:string,hint?:string,name:keyof Rules,choices:[number|boolean,string][],rules:Rules,defaults:Required<Rules>,edit:(rules:Rules)=>void}} props - The rule
 * @returns {any} Markup for the rule's field.
 */
const RuleField = ({ label, hint, name, choices, rules, defaults, edit }) => {
  const shared = choices.find(([value]) => value === defaults[name])?.[1];
  /** @param {string} text - Chosen value, empty to follow the default */
  const choose = text => {
    const { [name]: _old, ...rest } = rules;
    const chosen = choices.find(([value]) => String(value) === text);
    edit(chosen ? { ...rest, [name]: chosen[0] } : rest);
  };
  return html`<${SelectField}
    label=${label}
    hint=${hint}
    value=${String(rules[name] ?? '')}
    onChange=${choose}
    options=${[{ value: '', label: `Default (${shared})` }, ...choices.map(([value, text]) => ({ value: String(value), label: text }))]}
  />`;
};

/** Who has to approve a landing of one project.
 * @param {{rules:Rules,defaults:Required<Rules>,edit:(rules:Rules)=>void,orchestrator:boolean|null,editOrchestrator:(on:boolean|null)=>void}} props - Its own values and those of all projects
 * @returns {any} Markup for the project's approval rules.
 */
export const ProjectRules = props =>
  html`<${Card} title="Landing approvals">
    <div class="stack">
      <p class="muted small">
        What you don’t change follows the
        <a href="#/settings/landing">global defaults</a>. Owners and whoever
        manages this project can change it here, stricter or looser. Setting a
        value of its own asks for your passkey, unless it is the strictest one.
      </p>
      <${RuleField}
        ...${props}
        label=${settingName('landing.minApprovals')}
        name="minApprovals"
        choices=${[1, 2, 3, 4, 5].map(n => [n, String(n)])}
      />
      <${RuleField}
        ...${props}
        label=${settingName('landing.countOwnApprovals')}
        name="countOwnApprovals"
        choices=${YES_NO}
      />
      <${RuleField}
        label=${settingName('landing.orchestratorApproves')}
        hint=${HINTS['landing.orchestratorApproves']}
        name="orchestratorApproves"
        choices=${YES_NO}
        rules=${props.orchestrator === null ? {} : { orchestratorApproves: props.orchestrator }}
        defaults=${props.defaults}
        edit=${(/** @type {Rules} */ own) => props.editOrchestrator(own.orchestratorApproves ?? null)}
      />
    </div>
  <//>`;

/**
 * Share a schema request between both cards in the project editor.
 * @param {QueueProps & {locked?:boolean,rules?:Rules,editRules?:(rules:Rules)=>void,orchestrator?:boolean|null,editOrchestrator?:(on:boolean|null)=>void,git?:{value:string,onInput:(text:string)=>void,onInvalid:(invalid:boolean)=>void,trailers?:Record<string,string>,onTrailers?:(trailers:Record<string,string>|undefined)=>void}}} props - Optional Git editor and queue, and whether the viewer may change only the landing approvals
 * @returns {Markup} The selected project's merge queue overrides or a loading
 * error
 */
export function ProjectPolicies({
  git,
  rules,
  editRules,
  orchestrator = null,
  editOrchestrator = () => {},
  locked = false,
  ...queue
}) {
  const showQueue = queue.project.sourceKind === 'git';
  const settings = useResource(async signal => {
    const [schema, merge, policy, landing] = await Promise.all([
      api.get('/settings/schema', { signal }),
      showQueue && api.get('/settings/mergeQueue', { signal }),
      git && api.get('/settings/gitPolicy', { signal }),
      showQueue && editRules && api.get('/settings/landing', { signal }),
    ]);
    return { schema: schema.sections, merge, policy, landing };
  }, []);
  if (!settings.data) {
    return html`<${ErrorNotice}
      error=${settings.error}
      retry=${settings.reload}
    />`;
  }
  const { schema, merge, policy, landing } = settings.data;
  return html`
    ${queue.project.sourceKind === 'path' && html`<p class="muted small">${FOLDER_QUEUE}.</p>`}
    ${
      showQueue &&
      html`<${Locked} locked=${locked}
        ><${ProjectPolicy}
          ...${queue}
          schema=${schema.mergeQueue}
          defaults=${merge.value}
      /><//>`
    }
    ${landing && editRules && html`<${ProjectRules} rules=${rules ?? {}} defaults=${landing.value} edit=${editRules} orchestrator=${orchestrator} editOrchestrator=${editOrchestrator} />`}
    ${git && html`<${GitPolicy} ...${git} draftForm=${queue.draftForm} project=${queue.project.id} schema=${schema.gitPolicy} defaults=${policy.value} locked=${locked} />`}
  `;
}

/** What this card edits of a project. */
const SHOWN = ['mergeQueue', 'rules', 'orchestratorApproves'];

/** @param {ReturnType<typeof useProjectDraft>} form - Project draft
 * @returns {{rules:Rules,editRules:(rules:Rules)=>void,orchestrator:boolean|null,editOrchestrator:(on:boolean|null)=>void}} Its
 * landing approval rules, to show and change */
export const ruleProps = ({ values, set }) => ({
  rules: values.rules,
  editRules: set('rules'),
  orchestrator: values.orchestratorApproves,
  editOrchestrator: set('orchestratorApproves'),
});

/** Select a Git project without editing the global draft.
 * @returns {Markup} The project picker and selected merge queue overrides
 */
export function MergeProjects() {
  const projects = useProjects();
  const [id, select] = useState('');
  const [invalid, setInvalid] = useState(false);
  const all = /** @type {any[]} */ (projects.data?.projects ?? []);
  const options = all.filter(p => p.sourceKind === 'git');
  const folders = all.some(p => p.sourceKind === 'path');
  const project = options.find(p => p.id === id);
  const draft = useProjectDraft(project, '', SHOWN);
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
      toast('Merge queue settings saved.', 'ok');
    }
  };
  if (projects.loading) {
    return html`<${SkeletonCard} label="Loading project overrides" />`;
  }
  return html`<${Card} title="Settings of one project">
    <div class="stack">
      <${ErrorNotice} error=${projects.error} />
      <${SelectField}
        label="Git project"
        hint=${folders ? `${FOLDER_QUEUE}.` : undefined}
        value=${id}
        onChange=${choose}
        options=${[{ value: '', label: 'Choose a project' }, ...options.map(p => ({ value: p.id, label: p.name }))]}
      />
      ${
        project &&
        html`<${ProjectPolicies}
            locked=${!isAdmin()}
            onInvalid=${setInvalid}
            key=${id}
            project=${project}
            patch=${draft.values.mergeQueue ?? {}}
            edit=${draft.set('mergeQueue')}
            ...${ruleProps(draft)}
            draftForm=${draft}
          />
          <${DraftStatus} form=${draft} />
          <${FormActions}>
            <${ActionButton}
              class="primary"
              disabled=${invalid || draft.busy || !draft.dirty}
              onClick=${save}
              >Save<//
            >
          <//>`
      }
    </div>
  <//>`;
}
