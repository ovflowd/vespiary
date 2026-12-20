import { useLayoutEffect, useState } from 'preact/hooks';

import { ActionButton } from '../../components/buttons.mjs';
import { SelectField } from '../../components/fields.mjs';
import { GitPolicy } from '../../components/git-policy.mjs';
import { PolicyField, PolicyGroups } from '../../components/policy-fields.mjs';
import { SettingsCard } from '../../components/settings-card.mjs';
import { Card, ErrorNotice } from '../../components/ui.mjs';
import { api } from '../../lib/api.mjs';
import { useResource } from '../../lib/hooks.mjs';
import { html } from '../../lib/html.mjs';
import { policyIssues } from '../../lib/policy-draft.mjs';
import { location } from '../../lib/router.mjs';
import { toast } from '../../lib/toast.mjs';

/** @import {Patch} from '../../lib/policy-draft.mjs' */

const queueGroups = {
  Enrollment: ['baseBranches', 'queueReviewedWork'],
  Approval: ['approvalMode', 'approvalHours'],
  Safety: [
    'requireSignature',
    'allowBaselineFailures',
    'waitForRequiredCI',
    'pauseOnRedBase',
  ],
  Landing: [
    'mergeMethod',
    'speculativeGroupSize',
    'requeueOnMovedBase',
    'maxRetries',
    'queueFixOnFailure',
  ],
  Checks: ['checks'],
};

/** @typedef {{project:any,patch:Patch,edit:(patch:Patch)=>void,onInvalid:(invalid:boolean)=>void}} QueueProps */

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
  return html`<${SettingsCard}
    title="Merge queue"
    count=${Object.keys(patch).length}
    clear=${() => edit({})}
    dimmed=${!enabled}
    description=${enabled ? `Review and land changes for ${project.name}.` : 'Queue off. You can still prepare settings before enabling it.'}
    master=${html`<${PolicyField} ...${policy} path="enabled" />`}
  >
    <${PolicyGroups} ...${policy} groups=${queueGroups} />
  <//>`;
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
    ${git && html`<${GitPolicy} ...${git} project=${queue.project.id} schema=${schema.gitPolicy} defaults=${policy.value} />`}
  `;
}

/** Select a Git project without editing the global draft. */
export function MergeProjects() {
  const projects = useResource(signal => api.get('/projects', { signal }), []);
  const [project, select] = useState(/** @type {any} */ (null));
  const [invalid, setInvalid] = useState(false);
  const [patch, edit] = useState({});
  const options = /** @type {any[]} */ (projects.data?.projects ?? []).filter(
    p => p.sourceKind === 'git'
  );

  /** @param {string} next - Selected project */
  const choose = next => {
    const selected = options.find(p => p.id === next);
    select(selected);
    setInvalid(false);
    edit(selected?.providerOverrides?.mergeQueue ?? {});
  };
  const requested = location.value.query.get('project');
  useLayoutEffect(() => {
    if (requested && options.some(p => p.id === requested)) {
      choose(requested);
      document.getElementById('merge-overrides')?.scrollIntoView();
    }
  }, [requested, projects.loading]);
  /** Save just the project policy. */
  const save = async () => {
    const updated = await api.patch(
      `/projects/${encodeURIComponent(project.id)}`,
      {
        expectedVersion: project.version,
        providerOverrides: { ...project.providerOverrides, mergeQueue: patch },
      }
    );
    select((/** @type {any} */ current) =>
      current === project ? updated : current
    );
    await projects.reload();
    toast('Merge queue overrides saved.', 'ok');
  };
  return html`<${Card} id="merge-overrides" title="Project overrides">
    <${ErrorNotice} error=${projects.error} />
    <${SelectField}
      label="Git project"
      value=${project?.id ?? ''}
      onChange=${choose}
      options=${[{ value: '', label: 'Choose a project' }, ...options.map(p => ({ value: p.id, label: p.name }))]}
    />
    ${project && html`<${ProjectPolicies} onInvalid=${setInvalid} key=${project.id} project=${project} patch=${patch} edit=${edit} /><${ActionButton} disabled=${invalid} onClick=${save}>Save project overrides<//>`}
  <//> `;
}
