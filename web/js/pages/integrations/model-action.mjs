import { useState } from 'preact/hooks';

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
  const answer = useResource(
    signal =>
      project
        ? api.get('/projects', { signal })
        : api.get('/orchestrators', { signal }),
    [path]
  );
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
/** Say why the picked node cannot take the model typed since.
 * @param {any} entry - Node report
 * @param {string} runtime - Selected runtime
 * @param {string} model - Requested model
 * @returns {string} A message explaining why the node cannot perform the action
 */
const refusal = (entry, runtime, model) => {
  const { installed, pulling } = modelsOn(entry);
  const key = `${runtime}:${model}`;
  if (installed.has(key)) {
    return `${entry.node.name} already has ${model}.`;
  }
  return pulling.has(key)
    ? `${entry.node.name} is already pulling ${model}.`
    : `${entry.node.name} cannot take this model.`;
};
/** Follow the first eligible node until one is picked.
 * @param {any[]} nodes - Node reports
 * @param {any[]} targets - Eligible nodes
 * @param {string} nodeId - Node the page is filtered to
 * @param {boolean} typed - Whether the model can still change, which must not
 * send the download to another node than the picked one
 * @returns {{
 * target: (typeof nodes)[number] | undefined;
 * select: Dispatch<StateUpdater<string>>
 * }} The selected target or first eligible node, and its setter
 */
const useTarget = (nodes, targets, nodeId, typed) => {
  const [selected, select] = useState(
    targets.some(entry => entry.node.id === nodeId) ? nodeId : ''
  );
  const target = (typed ? nodes : targets).find(
    entry => entry.node.id === selected
  );
  return { target: target ?? targets[0], select };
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
  const targets = eligibleNodes(nodes, `${runtime}:${model}`, action);
  const { target, select } = useTarget(nodes, targets, nodeId, !row);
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
            options=${nodes.filter(entry => entry === target || targets.includes(entry)).map(({ node }) => ({ value: node.id, label: nodeLabel(node) }))}
            error=${blocked ? refusal(target, runtime, model) : undefined}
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
