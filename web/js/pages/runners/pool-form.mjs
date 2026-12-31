import { confirmAction } from '../../components/dialog.mjs';
import { CheckField } from '../../components/fields/check-field.mjs';
import { SelectField } from '../../components/fields/select-field.mjs';
import { TextField } from '../../components/fields/text-field.mjs';
import { FormFooter } from '../../components/forms/form-footer.mjs';
import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { toast } from '../../lib/toast.mjs';
import { useResource } from '../../lib/use-resource.mjs';
import { useSubmit } from '../../lib/use-submit.mjs';
import { kindView } from './kinds/index.mjs';
import {
  addBody,
  changeBody,
  poolNodes,
  restartText,
  savePool,
  usePoolDraft,
} from './pool-draft.mjs';
import { capitalized } from './slots.mjs';

/** @import { Markup } from '../../types.d.ts' */
/** @import { KindFieldsProps, RunnerKind } from './types.d.ts' */

/**
 * What a new pool needs that an existing one keeps: its kind, its node and
 * its name.
 *
 * @param {KindFieldsProps & { kinds: RunnerKind[], nodes: any[] }} props
 * - The form, its setters, the kinds that can be added and the runner nodes
 * @returns {Markup} The fields
 */
const PlacementFields = ({ draft, set, kinds, nodes, errors }) =>
  html`<${SelectField}
      label="Kind"
      value=${draft.kind}
      onChange=${set('kind')}
      options=${kinds.map(item => ({
        value: item.id,
        label: `${kindView(item.id).label}${item.experimental ? ' (experimental)' : ''}`,
      }))}
      hint=${kindView(draft.kind).hint}
    />
    <${SelectField}
      label="Node"
      value=${draft.node}
      onChange=${set('node')}
      options=${[
        { value: '', label: 'Choose a node' },
        ...nodes.map(node => ({ value: node.id, label: node.name })),
      ]}
      hint="Nodes with the runners capability. Satellites can run GitHub Actions pools only. Install the slots there as root first (vespiary install runners)."
      required=${true}
      error=${errors.node}
    />
    <${TextField}
      label="Name"
      value=${draft.name}
      onInput=${set('name')}
      placeholder=${`${draft.kind}-<node name>`}
      error=${errors.name}
    />`;

/**
 * The fields every pool has: its size, its label where its kind shows one,
 * and MCP access where its kind allows it.
 *
 * @param {KindFieldsProps} props - The form, its setters and the kind
 * @returns {Markup} The fields
 */
const SizeFields = ({ draft, set, kind, errors }) =>
  html`<div class="form-grid">
      <${TextField}
        label=${`${capitalized(kind?.unit ?? 'slot')}s`}
        type="number"
        inputmode="numeric"
        value=${draft.instances}
        onInput=${set('instances')}
        required=${true}
        error=${errors.instances}
        hint="Up to the number the node's install created."
      />
      ${
        kindView(draft.kind).usesLabel
          ? html`<${TextField}
              label="Label"
              value=${draft.label}
              onInput=${set('label')}
              placeholder=${draft.name || 'the pool name'}
              error=${errors.label}
              hint="The name runners show where sessions start. One word, no spaces."
            />`
          : null
      }
    </div>
    ${
      kind?.mcp
        ? html`<${CheckField}
            label="Give sessions Vespiary's MCP server"
            hint="Sessions get the runner role. Jobs they request wait for your approval."
            checked=${draft.mcp}
            onChange=${set('mcp')}
          />`
        : null
    }`;

/**
 * Adds a pool of any kind, or changes one: the fields every pool has, then
 * its kind's options and credential. The CLI does the same with
 * `vespiary runners add|set`.
 *
 * @param {{ pool: any, kinds: RunnerKind[], onDone: () => void,
 * onCancel?: () => void }} props - The pool to change (null to add one), the
 * kinds the API lists, what to do once done, and what closes a dialog
 * @returns {Markup} The form
 */
export const PoolForm = ({ pool, kinds, onDone, onCancel }) => {
  const usable = kinds.filter(item => item.enabled || item.id === pool?.kind);
  const fields = usePoolDraft(pool, usable[0]?.id ?? 'claude');
  const { draft } = fields;
  const nodes = useResource(signal => api.get('/nodes', { signal }), []);
  const kind = kinds.find(item => item.id === draft.kind);
  const runnerNodes = poolNodes(nodes.data?.nodes ?? [], kind);
  const view = kindView(draft.kind);
  const submit = useSubmit(async () => {
    if (pool === null) {
      await api.post('/runners', addBody(draft, view));
      toast('Pool added. It stays stopped until you start it.', 'ok');
      onDone();

      return;
    }

    const body = changeBody(draft, { view, mcp: Boolean(kind?.mcp), pool });
    const secret = view.toSecret(draft);
    const saved = await savePool(
      { pool, body, secret },
      { api, confirm: confirmAction, toast }
    );
    const restart = restartText(kind, pool, {
      body,
      secret: secret !== undefined,
    });

    if (saved) {
      toast(`${pool.name} updated.`, 'ok');

      if (restart) {
        toast(restart, 'info');
      }

      fields.saved(draft);
      onDone();
    }
  });
  const props = { ...fields, pool, kind, errors: submit.errors };

  return html`<form class="stack" onSubmit=${submit.onSubmit}>
    ${
      pool === null
        ? html`<${PlacementFields}
            ...${props}
            kinds=${usable}
            nodes=${runnerNodes}
          />`
        : null
    }
    <${SizeFields} ...${props} />
    <${view.Fields} ...${props} />
    <${FormFooter}
      busy=${submit.busy}
      label=${pool === null ? 'Add pool' : 'Save'}
      onCancel=${onCancel}
      error=${submit.error}
    />
  </form>`;
};
