/** @import {useDraftForm} from '../../lib/use-draft-form.mjs' */
import { html } from '../../lib/html.mjs';
import { isAdmin } from '../../lib/rights.mjs';
import { ChipsField } from '../chips-field.mjs';
import { CheckField } from '../fields/check-field.mjs';
import { TextField } from '../fields/text-field.mjs';

/** @import {Markup} from '../../types.d.ts' */

/** CPU settings for a project or a single job.
 * @param {{draft:Record<string,string>,set:(key:string)=>(value:string)=>void,project?:boolean}} props - Draft fields
 * @returns {Markup} Cores and optional CPU selection
 */
export const CpuFields = ({ draft, set, project }) => html`
  <div class="form-grid">
    <${TextField}
      label=${project ? 'CPU cores per job' : 'CPU cores'}
      type="number"
      step="0.01"
      min="0.01"
      value=${draft.cpuCores}
      onInput=${set('cpuCores')}
      placeholder=${project ? 'Node default' : 'Project or node default'}
      hint="Capped by the node. With 2 cores, node --test may run one file at a time."
    />
    ${
      project &&
      html`
        <${TextField}
          label="CPU cores for check jobs"
          type="number"
          step="0.01"
          min="0.01"
          value=${draft.checkCores}
          onInput=${set('checkCores')}
          placeholder="Job default"
          hint="For separate merge checks. The node caps both values."
        />
      `
    }
    <${TextField}
      label="CPU affinity"
      value=${draft.cpuAffinity}
      onInput=${set('cpuAffinity')}
      placeholder="0-3,6"
      hint="Optional CPU numbers or ranges. Requires cpuset support."
    />
  </div>
`;
/**
 * Show the queue placement controls reserved for owners.
 * @param {{edits: ReturnType<typeof useDraftForm>}} props - Job draft
 * @returns {Markup} Markup for “Labels”.
 */
export const NodeFields = ({ edits }) =>
  isAdmin() &&
  html`<${ChipsField}
      label="Labels"
      values=${edits.values.labels}
      onChange=${edits.set('labels')}
      draftEntry=${{ form: edits, path: 'labels' }}
      hint="Only nodes with these labels pick it up."
    />
    <${CpuFields} draft=${edits.values} set=${edits.set} />
    <${CheckField}
      label="GPU"
      checked=${edits.values.gpu}
      onChange=${edits.set('gpu')}
      hint="Runs on a node labelled gpu, one GPU job at a time, and gives its containers the GPU."
    />`;
