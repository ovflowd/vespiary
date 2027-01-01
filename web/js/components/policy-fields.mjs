import { useContext, useLayoutEffect, useRef } from 'preact/hooks';

import { html } from '../lib/html.mjs';
import { changeSetting, commandText } from '../lib/policy-draft.mjs';
import { choiceName, settingName } from '../lib/setting-names.mjs';
import { HINTS, humanize } from '../lib/settings-labels.mjs';
import { withinField } from '../lib/use-draft-form.mjs';
import { confirmAction } from './dialog.mjs';
import { DraftFieldScope } from './draft-status.mjs';
import { MarkdownField } from './markdown-field.mjs';
import { PolicyList } from './policy-list.mjs';
import { InheritedField, SettingRow } from './settings-card.mjs';

/** @import { ContextType, RefObject } from 'preact' */
/** @import {Markup} from '../types.d.ts' */
/** @import {Issue,Patch} from '../lib/policy-draft.mjs' */
/** @import {DraftForm} from './draft-status.mjs' */
/** @typedef {{section:string, schema:any, defaults:Patch, patch:Patch, edit:(patch:Patch)=>void, issues:Issue[], legacy?:Patch, notes?:Record<string,Markup>}} Policy */
/** @typedef {{name:string,path:string,label:string,value:any,schema:any,onChange:(value:any)=>void}} Control */

/** What a name does not say, by path or for the key in both sections.
 * @type {Record<string,string>} */
const help = {
  checks:
    'One program per line. Quote spaces on the command line only. Commands run without a shell.',
  rules: 'The first match wins. Human review always opens a pull request.',
  template: 'Use {why}, {job}, {reviews} and {trailers}.',
  'mergeQueue.mergeMethod': '',
  'gitPolicy.landing.baseBranches': 'Jobs never push to these.',
};

/**
 * @param {Control} props - Enumerated setting
 * @returns {Markup} Markup for the policy segments.
 */
const Choice = ({ label, value, schema, name, path, onChange }) => {
  const choices = /** @type {string[]} */ (schema.enum);
  if (name === 'approvalMode') {
    return html`<div class="policy-segments" role="group" aria-label=${label}>
      ${choices.map(
        choice =>
          html`<button
            type="button"
            class="small"
            aria-pressed=${value === choice}
            onClick=${() => onChange(choice)}
          >
            ${choiceName(path, choice)}
          </button>`
      )}
    </div>`;
  }
  return html`<select
    aria-label=${label}
    value=${value}
    onChange=${(/** @type {Event} */ event) => onChange(/** @type {HTMLSelectElement} */ (event.currentTarget).value)}
  >
    ${choices.map(choice => html`<option value=${choice}>${choiceName(path, choice)}</option>`)}
  </select>`;
};

/**
 * @param {Control} props - Numeric limit or duration
 * @returns {Markup} Markup for the policy quantity.
 */
const Quantity = ({ label, value, schema, onChange }) => {
  /** @param {Event} event - A blank input stays invalid, even when zero is allowed */
  const input = event => {
    const target = /** @type {HTMLInputElement} */ (event.currentTarget);
    onChange(target.value ? target.valueAsNumber : null);
  };
  return html`<input
    class="policy-quantity"
    type="number"
    aria-label=${label}
    min=${schema.minimum}
    max=${schema.maximum}
    value=${value ?? ''}
    onInput=${input}
  />`;
};

/**
 * @param {Control} props - Non-boolean setting
 * @returns {Markup} Markup for the choice.
 */
const Editor = props => {
  const { schema, name, label, value, onChange } = props;
  if (schema.enum) {
    return html`<${Choice} ...${props} />`;
  }
  if (schema.type === 'array') {
    return html`<${PolicyList} ...${props} />`;
  }
  if (schema.type === 'integer') {
    return html`<${Quantity} ...${props} />`;
  }
  if (name === 'template') {
    return html`<${MarkdownField}
      label=${html`<span class="sr-only">${label}</span>`}
      value=${value}
      limit=${schema.maxLength}
      onInput=${onChange}
    />`;
  }
  return html`<input
    aria-label=${label}
    value=${value}
    onInput=${(/** @type {Event} */ event) => onChange(/** @type {HTMLInputElement} */ (event.currentTarget).value)}
  />`;
};

/** @param {any} item - A rule, a hook, a generator or a command
 * @returns {string} One line of it */
function itemText(item) {
  if (Array.isArray(item)) {
    return commandText(item);
  }
  const { paths, command, ...rest } = item;
  if (command) {
    return [paths?.join(', '), commandText(command)].filter(Boolean).join(': ');
  }
  return Object.entries(rest)
    .map(([key, value]) => `${humanize(key)}: ${value}`)
    .join(', ');
}

/** What an empty setting stands for.
 * @type {Record<string,string>} */
const EMPTY = {
  'mergeQueue.firstFixModel': 'Job model',
  'mergeQueue.jobChecks': 'Same as the queue',
  'mergeQueue.localRepairModel': 'Off',
};

/**
 * Show inherited arrays in full on request, including command boundaries.
 * @param {string} path - Setting, with its section
 * @param {any} value - Default
 * @param {any} schema - Input shape
 * @returns {Markup} Summary
 */
function summary(path, value, schema) {
  if (path === 'mergeQueue.requiredChecks' && value === undefined) {
    return 'Branch protection for unattended landing';
  }
  if (Object.hasOwn(EMPTY, path) && !value?.length) {
    return EMPTY[path];
  }
  if (typeof value === 'boolean') {
    return value ? 'On' : 'Off';
  }
  if (Array.isArray(value)) {
    if (!value.length) {
      return path === 'mergeQueue.baseBranches' ? 'Project default' : 'None';
    }
    if (typeof value[0] === 'string') {
      return value.join(', ');
    }
    return html`<details>
      <summary>${value.length} set</summary>
      ${value.map(item => html`<div class="mono">${itemText(item)}</div>`)}
    </details>`;
  }
  if (schema.enum) {
    return choiceName(path, value);
  }
  return value ?? 'Project default';
}

/**
 * Count from one in row messages and keep exact array paths in Advanced.
 * @param {Issue[]} issues - Schema errors
 * @param {string} path - Field within the section
 * @returns {string[]} Messages for this control
 */
function rowErrors(issues, path) {
  return issues
    .filter(issue => issue.path === path || issue.path.startsWith(`${path}[`))
    .map(issue => {
      if (issue.path === path) {
        return issue.message;
      }
      const [item, member, arg] = issue.path
        .slice(path.length)
        .split(/[.[\]]/)
        .filter(Boolean);
      const position = `Item ${Number(item) + 1}`;
      const field =
        member &&
        (/^\d+$/.test(member)
          ? `Argument ${Number(member) + 1}`
          : humanize(member));
      const location = [position, field, arg && `Entry ${Number(arg) + 1}`];
      return [...location.filter(Boolean), issue.message].join(' · ');
    });
}

/** @param {ContextType<typeof DraftFieldScope>} parent - Project draft scope
 * @param {string} path - Leaf path
 * @returns {{ path: string; form: DraftForm; secret?: boolean } | null} The draft binding for the leaf field, or null without a matching field.
 */
function fieldScope(parent, path) {
  return parent && { ...parent, path: `${parent.path}.${path}` };
}

/**
 * Apply the replacement after clearing any affected pending inputs and row keys.
 * @param {DraftForm | undefined} form - Shared project draft
 * @param {string[]} paths - Replaced list paths or their parent scope
 * @param {() => void} replace - Change to apply after confirmation
 * @returns {Promise<boolean>} Whether the replacement was applied
 */
export async function replacePolicyLists(form, paths, replace) {
  const pending = Object.keys(form?.pending ?? {});
  if (paths.some(root => pending.some(path => withinField(path, root)))) {
    const confirmed = await confirmAction({
      title: 'Replace lists with unfinished entries?',
      body: 'Replacing these lists will discard their unfinished entries.',
      confirmLabel: 'Replace lists',
      danger: true,
    });
    if (!confirmed) {
      return false;
    }
  }
  for (const path of paths) {
    form?.clearPending(path);
  }
  replace();
  return true;
}

/** Pressing a setting's button replaces it, so focus goes on to what took its
 * place: the new field, the switch, or the button that brings it back.
 * @param {boolean} local - Whether the project has a value of its own
 * @returns {{ row: RefObject<HTMLElement | null>; leave: () => void; }} The row, and what to call before a button leaves */
const useRowFocus = local => {
  const row = useRef(/** @type {HTMLElement|null} */ (null));
  const moving = useRef(false);
  useLayoutEffect(() => {
    if (moving.current) {
      moving.current = false;
      const next = row.current?.querySelector(
        local
          ? '.setting-editor :is(input, select, textarea, button), .setting-end [role="switch"]'
          : '.setting-end button'
      );
      /** @type {HTMLElement|null|undefined} */ (next)?.focus();
    }
  }, [local]);
  /** Remember that the pressed button is about to leave. */
  const leave = () => {
    moving.current = true;
  };
  return { row, leave };
};

/**
 * @param {{label:string,checked:boolean,onChange:(checked:boolean)=>void,disabled?:boolean,describedBy?:string}} props - Switch of a yes or no setting
 * @returns {Markup} Markup for the policy toggle.
 */
export const Toggle = ({ label, checked, onChange, disabled, describedBy }) =>
  html`<button
    type="button"
    role="switch"
    class="policy-toggle"
    aria-label=${label}
    aria-describedby=${describedBy}
    aria-checked=${Boolean(checked)}
    disabled=${disabled}
    onClick=${() => onChange(!checked)}
  ></button>`;

/** @param {Pick<Policy,'schema'|'defaults'|'patch'>} policy - Section
 * @param {string} path - Leaf
 * @returns {{name:string,field:any,base:any,current:any}} Its schema, the value it inherits and the project's own */
function resolve({ schema, defaults, patch }, path) {
  const [parent, child] = path.split('.');
  return child
    ? {
        name: child,
        field: schema.properties[parent].properties[child],
        base: defaults[parent][child],
        current: patch[parent]?.[child],
      }
    : {
        name: parent,
        field: schema.properties[parent],
        base: defaults[parent],
        current: patch[parent],
      };
}

/**
 * @param {Control & {scope:ReturnType<typeof fieldScope>}} props - A project's own value and where its unfinished text is kept
 * @returns {Markup} Markup for the editor.
 */
const ScopedEditor = ({ scope, ...control }) =>
  html`<div class="setting-editor">
    <${DraftFieldScope.Provider} value=${scope}><${Editor} ...${control} /><//>
  </div>`;

/**
 * Resolve a sparse override and its reset source, including legacy queue values.
 * @param {Policy & {path:string}} props - Section and leaf
 * @returns {Markup} Markup for the setting row.
 */
export const PolicyField = ({ path, edit, issues, legacy, ...policy }) => {
  const draft = useContext(DraftFieldScope);
  const scope = fieldScope(draft, path);
  const { name, field, base, current } = resolve(policy, path);
  const local = current !== undefined;
  const { row, leave } = useRowFocus(local);
  const key = `${policy.section}.${path}`;
  const label = settingName(key);
  /**
   * @param {any} next - Undefined restores inheritance
   * @returns {void} No return value.
   */
  const change = next => edit(changeSetting(policy.patch, path, next));
  const toggle =
    field.type === 'boolean' &&
    html`<${Toggle}
      label=${label}
      checked=${local ? current : base}
      onChange=${(/** @type {boolean} */ next) => change(next)}
    />`;
  return html`<${SettingRow}
    label=${label}
    rowRef=${row}
    help=${help[key] ?? help[name] ?? HINTS[key]}
    errors=${rowErrors(issues, path)}
    line=${html`<${InheritedField}
      label=${label}
      local=${local}
      toggle=${toggle}
      summary=${summary(key, base, field)}
      source=${legacy && Object.hasOwn(legacy, name) ? 'Earlier setting' : 'Global'}
      onOverride=${() => {
        leave();
        change(base ?? (field.type === 'array' ? [] : ''));
      }}
      onReset=${() =>
        replacePolicyLists(scope?.form, scope ? [scope.path] : [], () => {
          leave();
          change(undefined);
        })}
    />`}
  >
    ${
      local &&
      !toggle &&
      html`<${ScopedEditor}
        scope=${scope}
        name=${name}
        path=${key}
        label=${label}
        value=${current}
        schema=${field}
        onChange=${change}
      />`
    }
    ${policy.notes?.[path]}
  <//>`;
};

/** @param {any} schema - Section schema
 * @param {string} path - Relative key
 * @returns {boolean} Whether there is more than one value to choose from */
const adjustable = (schema, path) => {
  const field = path
    .split('.')
    .reduce((node, key) => node.properties[key], schema);
  return field.minimum === undefined || field.minimum !== field.maximum;
};

/**
 * Titled groups of settings, in columns that keep their own height. A group in
 * no column takes the full width below them.
 * @param {Policy & {groups:Record<string,string[]>,columns:string[][]}} props - Ordered sections and their relative keys
 * @returns {Markup} Markup for the settings column.
 */
export const PolicyGroups = ({ groups, columns, ...policy }) => {
  /**
   * @param {string} title - Group to render
   * @returns {Markup} Markup for the policy field.
   */
  const group = title =>
    html`<section
      key=${title}
      class="settings-group"
      aria-label=${`${humanize(policy.section)} · ${title}`}
    >
      <h4>${title}</h4>
      ${groups[title]
        .filter(path => adjustable(policy.schema, path))
        .map(
          path => html`<${PolicyField} key=${path} ...${policy} path=${path} />`
        )}
    </section>`;
  const placed = new Set(columns.flat());
  return html`${columns.map(titles => html`<div class="settings-column">${titles.map(group)}</div>`)}
  ${Object.keys(groups)
    .filter(title => !placed.has(title))
    .map(group)}`;
};
