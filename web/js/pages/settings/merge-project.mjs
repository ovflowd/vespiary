import { useState } from 'preact/hooks';

import { ActionButton } from '../../components/buttons.mjs';
import { SelectField } from '../../components/fields.mjs';
import { SchemaForm } from '../../components/schema-form.mjs';
import { Card, ErrorNotice } from '../../components/ui.mjs';
import { api } from '../../lib/api.mjs';
import { useResource } from '../../lib/hooks.mjs';
import { html } from '../../lib/html.mjs';
import { toast } from '../../lib/toast.mjs';

/** @param {{project:any,patch:any,edit:(value:any)=>void}} props - Sparse overrides */
export function ProjectPolicy({ project, patch, edit }) {
  const settings = useResource(async signal => {
    const schema = await api.get('/settings/schema', { signal });
    const defaults = await api.get('/settings/mergeQueue', { signal });
    return { schema: schema.sections.mergeQueue, defaults: defaults.value };
  }, []);
  if (!settings.data) {
    return html`<${ErrorNotice} error=${settings.error} />`;
  }
  const legacy = project.providerOverrides?.land;
  const inherited = {
    ...settings.data.defaults,
    ...(legacy ? { queueReviewedWork: true, ...legacy } : {}),
  };
  const value = { ...inherited, ...patch };
  /** @param {any} next - Effective values after editing one field */
  const change = next => {
    const result = { ...patch };
    for (const key of Object.keys(next)) {
      if (next[key] === value[key]) {
        continue;
      }
      if (JSON.stringify(next[key]) === JSON.stringify(inherited[key])) {
        delete result[key];
      } else {
        result[key] = next[key];
      }
    }
    edit(result);
  };
  return html`<p>
      Overrides for ${project.name} ·
      ${Object.keys(patch).join(', ') || 'All settings inherited'}
    </p>
    <button type="button" onClick=${() => edit({})}>Clear overrides</button>
    <${SchemaForm}
      section="mergeQueue"
      schema=${settings.data.schema}
      value=${value}
      onChange=${change}
    />`;
}

/** Select a Git project without editing the global draft. */
export function MergeProjects() {
  const projects = useResource(signal => api.get('/projects', { signal }), []);
  const [project, select] = useState(/** @type {any} */ (null));
  const [patch, edit] = useState({});
  const options = /** @type {any[]} */ (projects.data?.projects ?? []).filter(
    p => p.sourceKind === 'git'
  );

  /** @param {string} next - Selected project */
  const choose = next => {
    const selected = options.find(p => p.id === next);
    select(selected);
    edit(selected?.providerOverrides?.mergeQueue ?? {});
  };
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
  return html`<${Card} title="Project overrides">
    <${ErrorNotice} error=${projects.error} />
    <${SelectField}
      label="Git project"
      value=${project?.id ?? ''}
      onChange=${choose}
      options=${[{ value: '', label: 'Choose a project' }, ...options.map(p => ({ value: p.id, label: p.name }))]}
    />
    ${project && html`<${ProjectPolicy} key=${project.id} project=${project} patch=${patch} edit=${edit} /><${ActionButton} onClick=${save}>Save project overrides<//>`}
  <//> `;
}
