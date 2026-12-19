import { useState } from 'preact/hooks';

import { html } from '../lib/html.mjs';
import { commandArgs, commandText } from '../lib/policy-draft.mjs';
import { humanize } from '../lib/settings-labels.mjs';
import { ChipsField, SelectField, TextField } from './fields.mjs';
import { Icon } from './icons.mjs';

/** @import {Markup} from '../types.d.ts' */
/** @typedef {{label:string, value:any, onChange:(next:any)=>void}} Editor */

/**
 * Preserve spaces and open quotes through intermediate argv changes.
 * @param {Editor} props - Program and argument vector
 * @returns {Markup} Single command line
 */
const Command = ({ label, value, onChange }) => {
  const [draft, setDraft] = useState({ text: '', key: '' });
  /** @param {Event} event - Command edit */
  const input = event => {
    const text = /** @type {HTMLInputElement} */ (event.currentTarget).value;
    const args = commandArgs(text);
    setDraft({ text, key: JSON.stringify(args) });
    onChange(args);
  };
  return html`<input
    class="mono"
    aria-label=${label}
    spellcheck="false"
    value=${draft.key === JSON.stringify(value) ? draft.text : commandText(value)}
    placeholder="npm test"
    onInput=${input}
  />`;
};

/** @type {Record<string,string>} */
const labels = {
  cwd: 'Working directory',
  timeoutSeconds: 'Timeout (seconds)',
  network: 'Network access',
  failure: 'On failure',
  kind: 'Job kind',
  minFiles: 'Minimum files',
  minLines: 'Minimum lines',
  approved: 'Approval required to match',
  target: 'Target branch',
  path: 'Path prefix',
  human: 'Require human review',
  action: 'Deliver by',
};

/**
 * Rule predicates distinguish omitted from false and zero.
 * @param {Editor & {schema:any, optional:boolean, name:string}} props - Member of a rule, hook or reviewer mapping
 * @returns {Markup} Typed input
 */
const Member = ({ name, label, schema, value, onChange, optional }) => {
  if (name === 'command') {
    return html`<div class="field">
      <span class="label">Command</span
      ><${Command} label=${label} value=${value} onChange=${onChange} />
    </div>`;
  }
  if (schema.type === 'array') {
    return html`<${ChipsField}
      label=${label}
      values=${value}
      onChange=${onChange}
    />`;
  }
  if (schema.type === 'boolean') {
    const options = [
      { value: '', label: name === 'approved' ? 'Any' : 'Default' },
      { value: 'true', label: 'Yes' },
      { value: 'false', label: 'No' },
    ];
    return html`<${SelectField}
      label=${label}
      options=${options}
      value=${String(value ?? '')}
      onChange=${(/** @type {string} */ next) => onChange(next ? next === 'true' : undefined)}
    />`;
  }
  if (schema.enum) {
    const choices = schema.enum.map((/** @type {string} */ key) => ({
      value: key,
      label: humanize(key.replaceAll('-', ' ')),
    }));
    return html`<${SelectField}
      label=${label}
      value=${value ?? ''}
      options=${optional ? [{ value: '', label: 'Any' }, ...choices] : choices}
      onChange=${(/** @type {string} */ next) => onChange(next || undefined)}
    />`;
  }
  const number = schema.type === 'integer';
  /** @param {string} next - Empty optional predicates match any value */
  const input = next => {
    if (next === '') {
      onChange(optional ? undefined : '');
    } else {
      onChange(number ? Number(next) : next);
    }
  };
  return html`<${TextField}
    label=${label}
    type=${number ? 'number' : 'text'}
    min=${schema.minimum}
    max=${schema.maximum}
    value=${String(value ?? '')}
    onInput=${input}
  />`;
};

/**
 * Expose every schema member while keeping unedited defaults sparse.
 * @param {Editor & {schema:any,actions:Markup}} props - List item
 * @returns {Markup} Rule, reviewer requirement or hook
 */
const RecordEditor = ({ label, schema, value, onChange, actions }) =>
  html`<fieldset class="policy-item">
    <legend>${label}</legend>
    ${Object.entries(schema.properties).map(([name, child]) => {
      const optional =
        !schema.required?.includes(name) && child.default === undefined;
      /** @param {any} next - Member value */
      const update = next => {
        const item = { ...value, [name]: next };
        if (next === undefined) {
          delete item[name];
        }
        onChange(item);
      };
      return html`<${Member}
        key=${name}
        name=${name}
        label=${labels[name] ?? humanize(name)}
        schema=${child}
        optional=${optional}
        value=${value[name] ?? child.default}
        onChange=${update}
      />`;
    })}
    ${actions}
  </fieldset>`;

/**
 * Move a command or rule without rewriting its arguments.
 * @param {{label:string,items:any[],index:number,onChange:(items:any[])=>void}} props - Ordered list position
 * @returns {Markup} Keyboard-accessible list actions
 */
const ItemActions = ({ label, items, index, onChange }) => {
  /** @param {number} offset - One step either way */
  const move = offset =>
    onChange(
      items
        .with(index, items[index + offset])
        .with(index + offset, items[index])
    );
  return html`<div class="policy-actions">
    ${[-1, 1].map(offset => {
      const direction = offset < 0 ? 'up' : 'down';
      return html`<button
        class="small ghost icon"
        type="button"
        aria-label=${`Move ${label} ${direction}`}
        disabled=${!items[index + offset]}
        onClick=${() => move(offset)}
      >
        <${Icon} name=${direction} />
      </button>`;
    })}
    <button
      class="small ghost icon"
      type="button"
      aria-label=${`Remove ${label}`}
      onClick=${() => onChange(items.toSpliced(index, 1))}
    >
      <${Icon} name="trash" />
    </button>
  </div>`;
};

/** @type {Record<string,[string,any]>} */
const entries = {
  checks: ['check', []],
  rules: ['rule', { action: 'branch' }],
  requiredReviewers: ['reviewer group', { path: '', reviewers: [] }],
};
const examples = ['npm test', 'npm run lint', 'npm run typecheck'];

/**
 * Edit ordered lists as one project override, matching how the server merges arrays.
 * @param {Editor & {name:string,schema:any}} props - Array and item schema
 * @returns {Markup} List editor
 */
export const PolicyList = ({ name, schema, value, onChange, label }) => {
  if (schema.items.type === 'string') {
    return html`<div class="policy-chips">
      <${ChipsField}
        label=${label}
        values=${value}
        placeholder=${name === 'baseBranches' ? 'Branch name' : label}
        onChange=${onChange}
      />
    </div>`;
  }
  const [kind, empty] = entries[name] ?? ['hook', { command: [] }];
  const full = value.length >= schema.maxItems;
  return html`<div class="policy-list">
    ${value.map((/** @type {any} */ item, /** @type {number} */ index) => {
      const title = `${kind} ${index + 1}`;
      const actions = html`<${ItemActions}
        label=${title}
        items=${value}
        index=${index}
        onChange=${onChange}
      />`;
      /** @param {any} next - Replacement item */
      const replace = next => onChange(value.with(index, next));
      return kind === 'check'
        ? html`<div class="policy-command">
            <${Command}
              label=${title}
              value=${item}
              onChange=${replace}
            />${actions}
          </div>`
        : html`<${RecordEditor}
            label=${title}
            schema=${schema.items}
            value=${item}
            onChange=${replace}
            actions=${actions}
          />`;
    })}
    <${AddItem}
      kind=${kind}
      full=${full}
      empty=${empty}
      value=${value}
      onChange=${onChange}
    />
  </div>`;
};

/** @param {{kind:string,full:boolean,empty:any,value:any[],onChange:(items:any[])=>void}} props - New list entries */
const AddItem = ({ kind, full, empty, value, onChange }) => html`
  <div class="settings-line">
    <button
      class="small ghost"
      type="button"
      disabled=${full}
      onClick=${() => onChange([...value, empty])}
    >
      <${Icon} name="plus" />Add ${kind}
    </button>
    ${
      kind === 'check' &&
      html`<span class="small muted">Script examples</span> ${examples.map(
          text =>
            html`<button
              type="button"
              class="small mono"
              disabled=${full}
              onClick=${() => onChange([...value, commandArgs(text)])}
            >
              ${text}
            </button>`
        )}`
    }
  </div>
`;
