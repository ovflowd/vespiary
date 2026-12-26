import { useRef, useState } from 'preact/hooks';

import { ActionButton } from '../../components/buttons/action-button.mjs';
import { Modal } from '../../components/dialog.mjs';
import { SelectField } from '../../components/fields/select-field.mjs';
import { TextField } from '../../components/fields/text-field.mjs';
import {
  nodeLabels,
  RUNTIME_LABELS,
} from '../../components/model-catalogue.mjs';
import { saveProjectModel } from '../../components/model-picker.mjs';
import { Empty } from '../../components/ui/empty.mjs';
import { ErrorNotice } from '../../components/ui/error-notice.mjs';
import { Loaded } from '../../components/ui/loaded.mjs';
import { api } from '../../lib/api.mjs';
import { ago, bytes } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { useProjects } from '../../lib/resources.mjs';
import { toast } from '../../lib/toast.mjs';
import { useResource } from '../../lib/use-resource.mjs';
import { modelsOn } from './families.mjs';

/** @import { ModelNode } from './models.mjs' */
/** @import { Dispatch, StateUpdater } from 'preact/hooks' */

/** @import {InventoryRow} from '../../components/model-inventory.mjs' */
/** @import {Markup} from '../../types.d.ts' */

/**
 * @param {{row:InventoryRow,project:boolean,close:()=>void}} props - Destination type and selection
 * @returns {Markup} Versioned project preference or orchestrator model change
 */
const Assign = ({ row, project, close }) => {
  const path = project ? 'projects' : 'orchestrators';
  const projects = useProjects(project);
  const orchestrators = useResource(
    signal =>
      project ? Promise.resolve(null) : api.get('/orchestrators', { signal }),
    [project]
  );
  const answer = project ? projects : orchestrators;
  const [id, setId] = useState('');
  /** @type {any[]} */
  const items = answer.data?.[path] ?? [];
  const target = items.find(item => item.id === id);
  /** Preserve unrelated project settings and the orchestrator's running mode. */
  const save = async () => {
    const preference = { model: row.name, effort: null };
    if (project) {
      const current = await api.get(`/projects/${encodeURIComponent(id)}`);
      await saveProjectModel(current, row.runtime, preference);
    } else {
      await api.patch(`/orchestrators/${encodeURIComponent(id)}`, {
        provider: row.runtime,
        ...preference,
      });
    }
    toast(
      project
        ? 'Project model saved.'
        : 'Model saved. Restart the orchestrator to apply it.',
      'ok'
    );
    close();
  };
  return html`<${ErrorNotice} error=${answer.error} retry=${answer.reload} />
    <${Loaded}
      loading=${answer.loading}
      empty=${!items.length}
      fallback=${html`<${Empty} title=${`No ${path}`} />`}
    >
      <p>
        ${project ? `Set the ${RUNTIME_LABELS[row.runtime]} preference for this project.` : 'The new model takes effect on restart.'}
      </p>
      <${SelectField}
        label=${project ? 'Project' : 'Orchestrator'}
        value=${id}
        onChange=${setId}
        options=${[{ value: '', label: 'Choose…' }, ...items.map(item => ({ value: item.id, label: item.name ?? item.id }))]}
      />
      <${ActionButton} class="primary" disabled=${!target} onClick=${save}
        >Use ${row.name}<//
      >
    <//>`;
};

/**
 * @typedef {{action:string,row?:InventoryRow,nodes:any[],nodeId:string,close:()=>void,reload:()=>Promise<void>,remove:(entry:any,row:InventoryRow)=>Promise<void>}} ActionProps
 */
/**
 * @param {ActionProps} props - Requested action
 * @returns {Markup} The model transfer dialog or node eligibility message
 */
export const ModelAction = props => {
  const { row, action, close, nodes } = props;
  const nodeLabel = nodeLabels(nodes);
  return html`<${Modal} open title=${action} onClose=${close}
    ><div class="stack">
      ${row && html`<strong>${RUNTIME_LABELS[row.runtime]} · ${row.name}</strong>`}
      ${
        row &&
        action === 'Details' &&
        row.copies.map(
          ({ entry, model }) =>
            html`<div>
              <strong>${nodeLabel(entry.node)}</strong>
              <p>
                ${model.detail} · ${bytes(model.sizeBytes)} · Pulled
                ${ago(model.modifiedAt)} · Last used
                ${model.lastUsedAt ? ago(model.lastUsedAt) : 'never'}
              </p>
            </div>`
        )
      }
      ${row && action.startsWith('Use') && html`<${Assign} row=${row} project=${action === 'Use for a project'} close=${close} />`}
      ${action !== 'Details' && !action.startsWith('Use') && html`<${Transfer} ...${props} />`}
    </div><//
  >`;
};
/** @param {any[]} nodes - Node reports
 * @param {string} key - Runtime and model
 * @param {string} action - Transfer operation
 * @returns {ModelNode[]} Nodes able to perform the requested model action
 */
const eligibleNodes = (nodes, key, action) => {
  const removing = action === 'Remove from a node…';
  return nodes.filter(entry => {
    if (entry.error) {
      return false;
    }
    const { installed, pulling } = modelsOn(entry);

    if (removing) {
      return installed.has(key);
    }
    const runtime = entry.runtimes.find((/** @type {any} */ report) =>
      key.startsWith(`${report.runtime}:`)
    );
    if (runtime?.supported === false) {
      return false;
    }
    if (action === 'Install on…' && installed.size) {
      return false;
    }
    return !installed.has(key) && !pulling.has(key);
  });
};
/** Stands in for the report of a node that left the cluster. */
const GONE = 'gone';
/** Say why the picked node cannot take or drop the model any more.
 * @param {any} entry - Node report
 * @param {string} runtime - Selected runtime
 * @param {string} model - Requested model
 * @param {boolean} removing - Whether the model leaves the node
 * @returns {string} A message explaining why the node cannot perform the action
 */
const refusal = (entry, runtime, model, removing) => {
  const { name } = entry.node;
  if (entry.error === GONE) {
    return `${name} is no longer in the cluster.`;
  }
  if (entry.error) {
    return `Cannot reach ${name}.`;
  }
  if (removing) {
    return `${name} no longer has ${model}.`;
  }
  const { installed, pulling } = modelsOn(entry);
  const key = `${runtime}:${model}`;
  if (installed.has(key)) {
    return `${name} already has ${model}.`;
  }
  return pulling.has(key)
    ? `${name} is already pulling ${model}.`
    : `${name} cannot take this model.`;
};
/** Keep the picked node, or the first one that could take or drop this model:
 * another model may choose another first one, news from the nodes may not.
 * @param {any[]} nodes - Node reports
 * @param {any[]} targets - Eligible nodes
 * @param {string} nodeId - Node the page is filtered to
 * @param {string} key - Runtime and model
 * @returns {{
 * target: (typeof nodes)[number] | undefined;
 * select: (id: string) => void
 * }} The selected target or first eligible node, and its setter
 */
const useTarget = (nodes, targets, nodeId, key) => {
  const [picked, pick] = useState(() =>
    targets.find(entry => entry.node.id === nodeId)
  );
  const first = useRef({ key, entry: targets[0] });
  if (first.current.key !== key || !first.current.entry) {
    first.current = { key, entry: targets[0] };
  }
  /**
   * @param {string} id - Chosen node
   * @returns {void} Nothing; the picked node changes.
   */
  const select = id => pick(nodes.find(entry => entry.node.id === id));
  const shown = picked ?? first.current.entry;
  const target = nodes.find(entry => entry.node.id === shown?.node.id);
  return { target: target ?? (shown && { ...shown, error: GONE }), select };
};
/**
 * @param {ActionProps} props - Selected transfer
 * @returns {Markup} The model and runtime fields with transfer controls
 */
const Transfer = ({ action, row, nodes, nodeId, close, reload, remove }) => {
  const [runtime, setRuntime] = useState(row?.runtime ?? 'ollama');
  const [name, setName] = useState(row?.name ?? '');
  const removing = action === 'Remove from a node…';
  const nodeLabel = nodeLabels(nodes);
  const model = name.trim();
  const key = `${runtime}:${model}`;
  const targets = eligibleNodes(nodes, key, action);
  const { target, select } = useTarget(nodes, targets, nodeId, key);
  const blocked = Boolean(target && !targets.includes(target));
  /** Start a transfer or ask for confirmation on the selected node. */
  const submit = async () => {
    if (removing && row) {
      close();
      await remove(target, row);
      return;
    }
    await api.post('/models/pull', {
      node: target.node.id,
      runtime,
      model,
    });
    toast(`Pulling ${model} onto ${nodeLabel(target.node)}.`, 'ok');
    close();
    await reload();
  };
  return html`${
    !row &&
    html`<${SelectField}
        label="Runtime"
        value=${runtime}
        onChange=${setRuntime}
        options=${Object.entries(RUNTIME_LABELS).map(([value, label]) => ({ value, label }))}
      />
      <${TextField}
        label="Model"
        value=${name}
        onInput=${setName}
        placeholder=${runtime === 'ollama' ? 'qwen3:8b' : 'mlx-community/model'}
      />`
  }
  ${
    target
      ? html`<${SelectField}
            label=${removing ? 'Remove from' : 'Install on'}
            value=${target.node.id}
            onChange=${select}
            options=${[...new Set([...nodes, target])].filter(entry => entry === target || targets.includes(entry)).map(({ node }) => ({ value: node.id, label: nodeLabel(node) }))}
            error=${blocked ? refusal(target, runtime, model, removing) : undefined}
          />
          <${ActionButton}
            class="primary"
            disabled=${!model || blocked}
            onClick=${submit}
            >${removing ? 'Review removal' : 'Pull model'}<//
          >`
      : html`<${Empty} title="No eligible node" />`
  }`;
};
