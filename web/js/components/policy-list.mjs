import { useContext, useLayoutEffect, useRef, useState } from 'preact/hooks';

import { sentenceCase } from '../lib/format.mjs';
import { html } from '../lib/html.mjs';
import { commandArgs, commandText } from '../lib/policy-draft.mjs';
import { choiceName } from '../lib/setting-names.mjs';
import { humanize } from '../lib/settings-labels.mjs';
import { IconButton } from './buttons/icon-button.mjs';
import { ChipsField } from './chips-field.mjs';
import { DraftFieldScope } from './draft-status.mjs';
import { SelectField } from './fields/select-field.mjs';
import { TextField } from './fields/text-field.mjs';
import { ArgumentsField } from './launch-fields.mjs';
import { AddButton } from './schema-fields.mjs';

/** @import { RefObject } from 'preact' */
/** @import { ContextType } from 'preact' */
/** @import {Markup} from '../types.d.ts' */
/** @typedef {{label:string, value:any, onChange:(next:any)=>void}} Editor */

/**
 * Preserve spaces and open quotes through intermediate argv changes.
 * @param {Editor} props - Program and argument vector
 * @returns {Markup} Single command line
 */
const Command = ({ label, value, onChange }) => {
  const [draft, setDraft] = useState({ text: '', key: '' });
  const scope = useContext(DraftFieldScope);
  const pending = scope?.form.pending[scope.path]?.text;
  const unfinished = scope?.form.warn && pending;
  /** @param {Event} event - Command edit */
  const input = event => {
    const text = /** @type {HTMLInputElement} */ (event.currentTarget).value;
    const args = commandArgs(text);
    const incomplete = text.trim() && !args.length;
    scope?.form.setPending(scope.path, incomplete ? text : '', scope.secret);
    if (!scope || !incomplete) {
      setDraft({ text, key: JSON.stringify(args) });
      onChange(args);
    }
  };
  const path = `${scope?.path}.arguments`;
  const adding = scope?.form.pending[path];
  return html`<input
      class="mono"
      aria-invalid=${unfinished ? true : undefined}
      aria-label=${label}
      spellcheck="false"
      value=${pending ?? (draft.key === JSON.stringify(value) ? draft.text : commandText(value))}
      readonly=${!!adding}
      placeholder="npm test"
      onInput=${input}
    />${unfinished && html`<span class="hint">You have an unfinished entry.</span>`}
    ${
      !pending &&
      value.length > 0 &&
      html`<details
        ref=${(/** @type {HTMLDetailsElement|null} */ panel) => {
          if (panel && adding) {
            panel.open = true;
          }
        }}
      >
        <summary class="small">Edit arguments</summary>
        <${DraftFieldScope.Provider} value=${scope && { ...scope, path }}>
          <${ArgumentsField}
            label="Arguments"
            value=${value.slice(1)}
            required
            onChange=${(/** @type {string[]} */ args) => onChange([value[0], ...args])}
          />
        <//>
      </details>`
    }`;
};

/** @type {Record<string,string>} */
const labels = {
  paths: 'Output paths',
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
      label: choiceName(name, key),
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
const RecordEditor = ({ label, schema, value, onChange, actions }) => {
  const scope = useContext(DraftFieldScope);
  return html`<fieldset class="policy-item">
    <legend>${sentenceCase(label)}</legend>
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
      return html`<${DraftFieldScope.Provider}
        value=${scope && { ...scope, path: `${scope.path}.${name}` }}
        ><${Member}
          key=${name}
          name=${name}
          label=${labels[name] ?? humanize(name)}
          schema=${child}
          optional=${optional}
          value=${value[name] ?? child.default}
          onChange=${update}
      /><//>`;
    })}
    ${actions}
  </fieldset>`;
};

/**
 * Move a command or rule without rewriting its arguments.
 * @param {{label:string,length:number,index:number,move:(offset:number)=>void,remove:()=>void}} props - Ordered list position
 * @returns {Markup} Keyboard-accessible list actions
 */
const ItemActions = ({ label, length, index, move, remove }) => {
  return html`<div class="policy-actions control-row" data-size="small">
    ${[-1, 1].map(offset => {
      const direction = offset < 0 ? 'up' : 'down';
      return html`<${IconButton}
        label=${`Move ${label} ${direction}`}
        disabled=${index + offset < 0 || index + offset >= length}
        onClick=${() => move(offset)}
        icon=${direction}
      />`;
    })}
    <${IconButton} label=${`Remove ${label}`} onClick=${remove} icon="trash" />
  </div>`;
};

/** @type {Record<string,[string,any]>} */
const entries = {
  checks: ['check', []],
  jobChecks: ['job check', []],
  regenerate: ['generator', { paths: [], command: [] }],
  rules: ['rule', { action: 'branch' }],
  requiredReviewers: ['reviewer group', { path: '', reviewers: [] }],
};
const examples = ['npm test', 'npm run lint', 'npm run typecheck'];
let nextRowId = 0;

/** @template T
 * @param {T[]} items - Values or their row keys
 * @param {number} from - Current position
 * @param {number} to - Adjacent position
 * @returns {T[]} The candidate rows nearest the prior focus position.
 */
const swap = (items, from, to) =>
  items.with(from, items[to]).with(to, items[from]);

/** @param {ContextType<typeof DraftFieldScope>} scope - Shared policy draft
 * @param {number} count - Number of visible rows
 * @returns {{ keys: string[]; remember: (next: string[]) => void }} The keys and remember.
 */
export const useRowKeys = (scope, count) => {
  const localKeys = useRef(/** @type {string[] | undefined} */ (undefined));
  const stored = scope
    ? scope.form.listKeys.get(scope.path)
    : localKeys.current;
  const keys = Array.from(
    { length: count },
    (_, index) =>
      stored?.[index] ?? (stored ? `row-${++nextRowId}` : String(index))
  );
  /** @param {string[]} next - Current order of stable row keys */
  const remember = next => {
    if (scope) {
      scope.form.listKeys.set(scope.path, next);
    } else {
      localKeys.current = next;
    }
  };
  remember(keys);
  return { keys, remember };
};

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
  return html`<${PolicyRows}
    name=${name}
    schema=${schema}
    value=${value}
    onChange=${onChange}
  />`;
};

/** Move focus from a removed row to the next one, or to the Add button.
 * @param {number} count - Rows shown
 * @returns {{ list: RefObject<HTMLElement | null>; focusRow: (index: number) => void }} The list and focus row.
 */
const useRemovedFocus = count => {
  const list = useRef(/** @type {HTMLElement|null} */ (null));
  const removed = useRef(-1);
  useLayoutEffect(() => {
    if (removed.current < 0) {
      return;
    }
    const rows = list.current?.children ?? [];
    const next = rows[removed.current]?.querySelector('input, select, button');
    removed.current = -1;
    /** @type {HTMLElement|null|undefined} */ (next)?.focus();
  }, [count]);
  /** @param {number} index - Row about to go. The Add button follows the last */
  const focusRow = index => {
    removed.current = index;
  };
  return { list, focusRow };
};

/**
 * @param {Omit<Editor, 'label'> & {name:string,schema:any}} props - Ordered policy records
 * @returns {Markup} Markup for the item actions.
 */
const PolicyRows = ({ name, schema, value, onChange }) => {
  const scope = useContext(DraftFieldScope);
  const [kind, empty] = entries[name] ?? ['hook', { command: [] }];
  const full = value.length >= schema.maxItems;
  const { keys, remember } = useRowKeys(scope, value.length);
  const { list, focusRow } = useRemovedFocus(value.length);
  /** @param {any} item - Newly added policy row */
  const add = item => {
    remember([...keys, `row-${++nextRowId}`]);
    onChange([...value, item]);
  };
  return html`<div class="policy-list" ref=${list}>
    ${value.map((/** @type {any} */ item, /** @type {number} */ index) => {
      const title = `${kind} ${index + 1}`;
      const key = keys[index];
      const row = scope && { ...scope, path: `${scope.path}.${key}` };
      /** @param {number} offset - Adjacent position relative to the row */
      const move = offset => {
        remember(swap(keys, index, index + offset));
        onChange(swap(value, index, index + offset));
      };
      /** Remove the row and its unfinished entries together. */
      const remove = () => {
        focusRow(index);
        remember(keys.toSpliced(index, 1));
        row?.form.clearPending(row.path);
        onChange(value.toSpliced(index, 1));
      };
      const actions = html`<${ItemActions}
        label=${title}
        length=${value.length}
        index=${index}
        move=${move}
        remove=${remove}
      />`;
      /**
       * @param {any} next - Replacement item
       * @returns {void} No return value.
       */
      const replace = next => onChange(value.with(index, next));
      const content =
        schema.items.type === 'array'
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
      return html`<${DraftFieldScope.Provider} key=${key} value=${row}
        >${content}<//
      >`;
    })}
    <${AddItem} kind=${kind} full=${full} empty=${empty} add=${add} />
  </div>`;
};

/**
 * @param {{kind:string,full:boolean,empty:any,add:(item:any)=>void}} props - New list entries
 * @returns {Markup} Markup for the add button.
 */
const AddItem = ({ kind, full, empty, add }) => html`
  <div class="settings-line">
    <${AddButton} disabled=${full} onClick=${() => add(empty)}>Add ${kind}<//>
    ${
      kind === 'check' &&
      html`<span class="small muted">Script examples</span> ${examples.map(
          text =>
            html`<button
              type="button"
              class="small mono"
              disabled=${full}
              onClick=${() => add(commandArgs(text))}
            >
              ${text}
            </button>`
        )}`
    }
  </div>
`;
