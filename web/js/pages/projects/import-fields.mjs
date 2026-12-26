import { ChipsField } from '../../components/chips-field.mjs';
import { TextField } from '../../components/fields/text-field.mjs';
import { FormFooter } from '../../components/forms/form-footer.mjs';
import { html } from '../../lib/html.mjs';

/** @import { Markup } from '../../types.d.ts' */

/** @import { useProjectSubmit } from '../../components/dialog.mjs' */

/**
 * The required, lowercase name of an imported project.
 * @param {string} name - Draft name
 * @param {(value:string)=>void} setName - Updates the draft
 * @param {string} [error] - Validation for the name field
 * @returns {Markup} The name field with validation feedback
 */
export const importName = (name, setName, error) =>
  html`<${TextField}
    label="Name"
    value=${name}
    onInput=${(/** @type {string} */ value) => setName(value.toLowerCase())}
    required=${true}
    error=${error}
  />`;

/**
 * Labels for the new project, with unfinished input retained in the draft.
 * @param {string[]} labels - Draft labels
 * @param {(value:string[])=>void} setLabels - Updates the draft
 * @param {ReturnType<typeof useProjectSubmit>['labelDraft']} pending - Unfinished label
 * @returns {Markup} The label editor and its pending state
 */
export const importLabels = (labels, setLabels, pending) =>
  html`<${ChipsField}
    label="Labels"
    draftState=${pending}
    values=${labels}
    onChange=${setLabels}
  />`;

/**
 * Submits the import or goes back to the previous step.
 * @param {ReturnType<typeof useProjectSubmit>} form - The submission
 * @param {()=>void} cancel - The Back action
 * @returns {Markup} The import and back controls for the current step
 */
export const importFooter = (form, cancel) =>
  html`<${FormFooter}
    ...${form}
    label="Import project"
    onCancel=${cancel}
    cancelLabel="Back"
  />`;
