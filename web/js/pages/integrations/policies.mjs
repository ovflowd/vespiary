import { SelectField } from '../../components/fields/select-field.mjs';
import { html } from '../../lib/html.mjs';
import { useCatalogDraft } from './catalog-draft.mjs';

/** @import { Markup } from '../../types.d.ts' */
const choices = [
  { value: 'ask', label: 'Ask each time' },
  { value: 'once', label: 'Ask once per job' },
  { value: 'allow', label: 'Allow' },
  { value: 'deny', label: 'Deny' },
];
/** @param {string} policy - A tool's approval rule
 * @returns {string} The rule in words */
export const policyText = policy =>
  choices.find(choice => choice.value === policy)?.label ?? policy;

/**
 * @param {{initial:any,apply:(input:any)=>void}} props - Reviewed declaration
 * @returns {Markup} The default and per-tool approval policy fields
 */
export const Policies = ({ initial, apply }) => {
  const { action, edit, conflict } = useCatalogDraft(initial);
  const draft = action.server;
  /**
   * @param {any} server - Edited policies
   * @returns {void} No value
   */
  const set = server => edit({ ...action, server });
  return html`<fieldset class="stack">
    <legend>Tool approval policies</legend>
    <${SelectField}
      label="Server default"
      value=${draft.policy ?? 'ask'}
      options=${choices}
      onChange=${(/** @type {string} */ policy) => set({ ...draft, policy })}
    />
    ${draft.tools.map(
      (/** @type {any} */ tool, /** @type {number} */ i) =>
        html`<${SelectField}
          key=${tool.name}
          label=${tool.name}
          value=${tool.policy ?? ''}
          options=${[{ value: '', label: 'Use server default' }, ...choices]}
          onChange=${(/** @type {string} */ policy) => {
            const next = structuredClone(draft);
            next.tools[i].policy = policy || undefined;
            set(next);
          }}
        />`
    )}
    ${conflict}<button disabled=${!!conflict} onClick=${() => apply(action)}>
      Save policies and request approval
    </button>
  </fieldset>`;
};
