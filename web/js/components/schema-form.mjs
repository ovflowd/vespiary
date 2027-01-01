import { createContext } from 'preact';
import { useContext } from 'preact/hooks';

import { html } from '../lib/html.mjs';
import { settingName } from '../lib/setting-names.mjs';
import {
  HINTS,
  isByteCount,
  MANAGED_ELSEWHERE,
} from '../lib/settings-labels.mjs';
import { IconButton } from './buttons/icon-button.mjs';
import { ChoicesField } from './choices-field.mjs';
import { DraftFieldScope } from './draft-status.mjs';
import { FieldRow } from './field-row.mjs';
import { Fieldset } from './fields/fieldset.mjs';
import { Locked } from './fields/form-lock.mjs';
import { TextField } from './fields/text-field.mjs';
import { ArgumentsField, EnvironmentField } from './launch-fields.mjs';
import { TargetFields } from './model-picker.mjs';
import { modelSetting } from './model-settings.mjs';
import { useRowKeys } from './policy-list.mjs';
import { ProviderFallback } from './provider-fallback.mjs';
import {
  AddButton,
  BooleanField,
  BytesField,
  EnumField,
  isSecretField,
  ListField,
  ManagedField,
  NumberField,
  RecordField,
  SecretField,
  StringField,
  UnsupportedField,
} from './schema-fields.mjs';

/** @import { FieldProps } from './schema-fields.mjs' */
/** @import { DraftForm } from './draft-status.mjs' */
/** @import { Markup } from '../types.d.ts' */

/**
 * Paths of the settings a search matched, marked in the form. Empty when
 * nothing is searched.
 */
export const SettingsMatches = createContext(
  /** @type {ReadonlySet<string>} */ (new Set())
);

/**
 * Whether the viewer may change a setting, by its dotted path; null when they
 * may change every one.
 */
export const SettingsAccess = createContext(
  /** @type {((path: string) => boolean) | null} */ (null)
);

/**
 * A setting the viewer may read but not change, disabled.
 *
 * @param {{ path: string, children: Markup }} props - Its path and its field
 * @returns {Markup} The field
 */
const Permitted = ({ path, children }) => {
  const access = useContext(SettingsAccess);

  return html`<${Locked} locked=${Boolean(access) && !access?.(path)}
    >${children}<//
  >`;
};

/**
 * Marks a setting that a search matched.
 *
 * @param {{ path: string, children: Markup }} props - Its path and its field
 * @returns {Markup} The field, marked when it matched
 */
const Matched = ({ path, children }) => {
  const matches = useContext(SettingsMatches);
  if (!matches.has(path)) {
    return children;
  }

  return html`<div class="setting-match" data-path=${path}>${children}</div>`;
};

/** Item types a list setting may have to be edited as chips. */
const SchemaDraft = createContext(
  /** @type {{form: DraftForm, root: string} | null} */ (null)
);

const LIST_ITEM_TYPES = new Set(['string', 'integer', 'number']);

/**
 * A nullable schema (`anyOf` of one type and null) as that type plus a flag.
 *
 * @param {any} schema - JSON Schema of a setting
 * @returns {{ schema: any, nullable: boolean }} The schema without the null
 * branch, and whether it had one
 */
const unwrapNullable = schema => {
  if (Array.isArray(schema?.anyOf)) {
    const branches = schema.anyOf.filter(
      (/** @type {any} */ branch) => branch.type !== 'null'
    );
    if (branches.length === 1 && branches.length < schema.anyOf.length) {
      return {
        schema: { ...branches[0], default: schema.default },
        nullable: true,
      };
    }
  }

  return { schema, nullable: false };
};

/**
 * The component that edits a value of this schema.
 *
 * @param {any} schema - JSON Schema, nullability unwrapped
 * @param {string} name - The setting's key
 * @param {unknown} value - Its current value
 * @returns {(props: any) => Markup} The field component
 */
const fieldFor = (schema, name, value) => {
  if (['extraArgs', 'args'].includes(name) && schema.items?.type === 'string') {
    return ArgumentsField;
  }
  if (schema.type === 'object') {
    if (schema.properties) {
      return ObjectField;
    }
    return name === 'env' ? EnvironmentField : RecordField;
  }

  if (schema.type === 'boolean') {
    return BooleanField;
  }

  if (Array.isArray(schema.enum)) {
    return EnumField;
  }

  switch (schema.type) {
    case 'array':
      return arrayField(schema);
    case 'integer':
      return isByteCount(name) ? BytesField : NumberField;
    case 'number':
      return NumberField;
    case 'string':
      return isSecretField(name, value) ? SecretField : StringField;
    default:
      return UnsupportedField;
  }
};

/** @typedef {{provider:string,model?:string|null,effort?:string|null}} FallbackRow */

/**
 * The fallbacks as rows the form edits. An unset effort has no key, so the
 * rows stay equal after a draft is stored as JSON.
 * @param {any} value - Swarm settings
 * @returns {FallbackRow[]} One row per target
 */
export const rowsOfFallbacks = ({ fallbacks = [], fallbackEfforts }) =>
  fallbacks.map((/** @type {string} */ spec) => {
    const [provider, ...parts] = spec.split(':');
    const effort = fallbackEfforts?.[spec];
    return {
      provider,
      model: parts.join(':'),
      ...(effort !== undefined && { effort }),
    };
  });

/**
 * Duplicate targets can exist while editing, but the settings map has one
 * effort per target. Only convert the rows when the user saves.
 * @param {any} draft - Edited swarm settings
 * @returns {Record<string, unknown>} Settings merge patch
 */
export const swarmPatch = draft => {
  const { fallbackRows, ...settings } = draft;
  if (!fallbackRows) {
    return settings;
  }
  const fallbackEfforts = { ...settings.fallbackEfforts };
  for (const spec of settings.fallbacks) {
    if (Object.hasOwn(fallbackEfforts, spec)) {
      fallbackEfforts[spec] = null;
    }
  }
  /** @type {string[]} */
  const fallbacks = [];
  for (const { provider, model, effort } of fallbackRows) {
    const spec = [provider, model].filter(Boolean).join(':');
    if (fallbacks.includes(spec)) {
      throw new Error(
        `Choose a different fallback. ${spec} is already in the list.`
      );
    }
    fallbacks.push(spec);
    if (effort !== undefined) {
      fallbackEfforts[spec] = effort;
    }
  }
  return { ...settings, fallbacks, fallbackEfforts };
};

/**
 * Edit ordered fallback targets independently until save.
 * @param {{value:any,onChange:(next:any)=>void}} props - Swarm draft
 * @returns {Markup} Ordered targets
 */
const Fallbacks = ({ value, onChange }) => {
  /** @type {FallbackRow[]} */
  const rows = value.fallbackRows ?? rowsOfFallbacks(value);
  /**
   * @param {FallbackRow[]} fallbackRows - Updated targets
   * @returns {void} No return value.
   */
  const edit = fallbackRows => onChange({ ...value, fallbackRows });
  return html`<${Fieldset} legend="Fallbacks">
    ${rows.map(
      (target, index) =>
        html`<div class="setting-item">
          <div>
            <${TargetFields}
              target=${target}
              onChange=${(/** @type {FallbackRow} */ next) => edit(rows.with(index, next))}
            />
          </div>
          <${IconButton}
            icon="trash"
            label=${`Remove fallback ${index + 1}`}
            onClick=${() => edit(rows.toSpliced(index, 1))}
          />
        </div>`
    )}
    <${AddButton}
      onClick=${() => edit([...rows, { provider: 'claude', effort: null }])}
      >Add fallback<//
    >
  <//>`;
};

/**
 * The model selection of each orchestrator beside the default one.
 *
 * @param {string} path - The section
 * @param {any} value - Its value
 * @param {(value: any) => void} onChange - Change handler
 * @returns {Markup[] | undefined} A fieldset each
 */
const instanceFields = (path, value, onChange) =>
  value.instances?.map(
    (/** @type {any} */ item, /** @type {number} */ index) => {
      /**
       * @param {any} next - Edited orchestrator
       * @returns {void} No return value.
       */
      const change = next =>
        onChange({ ...value, instances: value.instances.with(index, next) });
      return html` <${Permitted} path=${`${path}.instances`}
        ><${Fieldset} legend=${item.id}
          ><${TargetFields}
            role="orchestrator"
            target=${item}
            onChange=${change} /><${ProviderFallback}
            target=${item}
            onChange=${change} /><//
      ><//>`;
    }
  );

/**
 * One field per property of an object schema.
 *
 * @param
 * {{ path: string, schema: any, value: any, onChange: (value: any) => void }}
 * props - Path of the object, its schema, value and change handler
 * @returns {Markup} The fields
 */
const PropertyFields = ({ path, schema, value, onChange }) =>
  Object.entries(schema.properties ?? {}).map(([key, child]) => {
    if (
      (path === 'swarm' || path === 'orchestrator') &&
      schema.properties.model
    ) {
      if (key === 'provider') {
        return html`<${Permitted} path=${`${path}.provider`}
          ><${TargetFields} role=${path} target=${value} onChange=${onChange}
        /><//>`;
      }
      if (['model', 'effort', 'nodeModels', 'fallbackEfforts'].includes(key)) {
        return null;
      }
      if (key === 'fallbacks') {
        return html`<${Permitted} path=${`${path}.fallbacks`}
          >${
            path === 'swarm'
              ? html`<${Fallbacks} value=${value} onChange=${onChange} />`
              : html`<${ProviderFallback}
                  target=${value}
                  onChange=${onChange}
                />`
          }<//
        >`;
      }
      if (key === 'instances') {
        return instanceFields(path, value, onChange);
      }
    }
    if (
      ['swarm', 'orchestrator', 'swarm.review'].includes(path) &&
      ['account', 'accountFailover'].includes(key)
    ) {
      return null;
    }
    const picker = modelSetting(path, key, value, onChange);
    if (picker) {
      return html`<${Matched} path=${`${path}.${key}`}
        ><${Permitted} path=${`${path}.${key}`}>${picker}<//><//
      >`;
    }
    return html`<${SchemaField}
      path=${`${path}.${key}`}
      name=${key}
      schema=${child}
      value=${value?.[key]}
      onChange=${(/** @type {any} */ next) => onChange({ ...value, [key]: next })}
    />`;
  });

/**
 * A fieldset for a nested object setting.
 *
 * @param
 * {{ path: string, label: Markup, schema: any, value: any, onChange: (value: any) => void }}
 * props - The field
 * @returns {Markup} The fieldset
 */
const ObjectField = ({ path, label, schema, value, onChange }) =>
  html`<${Fieldset} legend=${label}>
    <${PropertyFields}
      path=${path}
      schema=${schema}
      value=${value}
      onChange=${onChange}
    />
  <//>`;

/**
 * @param {string} [text] - A hint with commands between backticks
 * @returns {Markup | undefined} The hint with its commands as code
 */
const withCode = text =>
  text?.includes('`')
    ? text
        .split('`')
        .map((part, index) => (index % 2 ? html`<code>${part}</code>` : part))
    : text;

/**
 * The editor of one setting, chosen by its schema.
 *
 * @param
 * {{ path: string, name: string, schema: any, value: any, onChange: (value: any) => void }}
 * props - Dotted path, key, JSON Schema, value and change handler
 * @returns {Markup} The field
 */
const SchemaField = ({ path, name, schema: raw, value, onChange }) => {
  const context = useContext(SchemaDraft);
  const fieldPath = context ? path.slice(context.root.length + 1) : path;
  const label = settingName(path);
  const managed = MANAGED_ELSEWHERE[path];
  if (managed) {
    return html`<${Matched} path=${path}
      ><${ManagedField} label=${label} managed=${managed}
    /><//>`;
  }

  const { schema, nullable } = unwrapNullable(raw);
  if (schema.minimum !== undefined && schema.minimum === schema.maximum) {
    return null;
  }
  const quota = path === 'executor.limits.cpuQuota';
  const Field = quota ? NumberField : fieldFor(schema, name, value);

  const entry = context && { form: context.form, path: fieldPath };
  const field = html`<${DraftFieldScope.Provider} value=${entry}
    ><${Field}
      path=${path}
      name=${name}
      trim=${name === 'extraArgs'}
      label=${label}
      hint=${withCode(HINTS[path])}
      schema=${schema}
      nullable=${nullable}
      value=${quota && value ? Number.parseFloat(value) / 100 : value}
      onChange=${quota ? (/** @type {number|null} */ cores) => onChange(cores === null ? null : `${Math.round(cores * 100)}%`) : onChange}
  /><//>`;
  return html`<${Matched} path=${path}
    >${
      // The fields of an object are locked one by one.
      Field === ObjectField
        ? field
        : html`<${Permitted} path=${path}>${field}<//>`
    }<//
  >`;
};

/**
 * Form generated from a settings section's JSON Schema (served by GET
 * /settings/schema), or from one entry of a section edited per entry.
 *
 * @param
 * {{ section: string, schema: any, value: any, onChange: (value: any) => void, draftForm?: DraftForm, root?: string }}
 * props - Path of the section or entry, its schema, value and change handler
 * @returns {Markup} The form fields
 */
export const SchemaForm = ({
  section,
  schema,
  value,
  onChange,
  draftForm,
  root = section,
}) =>
  html`<${SchemaDraft.Provider}
    value=${draftForm ? { form: draftForm, root } : null}
    ><div class="form">
      <${PropertyFields}
        path=${section}
        schema=${schema}
        value=${value}
        onChange=${onChange}
      /></div
  ><//>`;

/**
 * @param {{label:Markup,value:string[][],onChange:(next:string[][])=>void,hint:any}} props - Ordered argument vectors
 * @returns {Markup} Markup for the muted.
 */
function Commands({ label, value = [], onChange, hint }) {
  const scope = useContext(DraftFieldScope);
  const { keys, remember } = useRowKeys(scope, value.length);
  return html`<${Fieldset} legend=${label}
    ><p class="muted small">${hint}</p>
    ${value.map((args, i) => {
      /**
       * @param {string[]} argv - Replacement command
       * @returns {void} No return value.
       */
      const replace = argv => onChange(value.with(i, argv));
      const row = scope && { ...scope, path: `${scope.path}.${keys[i]}` };
      /** Remove unfinished input with its check. */
      const remove = () => {
        remember(keys.toSpliced(i, 1));
        row?.form.clearPending(row.path);
        onChange(value.toSpliced(i, 1));
      };
      return html`<div class="stack" key=${keys[i]}>
        <${FieldRow}>
          <${TextField}
            label=${`Check ${i + 1} · Program`}
            value=${args[0] ?? ''}
            required
            onInput=${(/** @type {string} */ next) => replace([next, ...args.slice(1)])}
          />
          <${IconButton}
            icon="trash"
            label=${`Remove check ${i + 1}`}
            onClick=${remove}
          />
        <//>
        <${DraftFieldScope.Provider} value=${row}
          ><${ArgumentsField}
            label=${`Check ${i + 1} arguments`}
            value=${args.slice(1)}
            required
            onChange=${(/** @type {string[]} */ next) => replace([args[0], ...next])}
        /><//>
      </div>`;
    })}
    <${AddButton} onClick=${() => onChange([...value, ['']])}>Add check<//><//
  >`;
}

/**
 * @param {any} schema - List item schema
 * @returns {(({ label, value, onChange, hint }: { label: Markup; value: string[][]; onChange: (next: string[][]) => void; hint: any }) => any) | (({ label, schema, value, onChange, hint }: FieldProps) => Markup)} The component that edits the schema's array item type.
 */
function arrayField(schema) {
  if (schema.items?.type === 'array' && schema.items.items?.type === 'string') {
    return Commands;
  }
  if (schema.items?.enum) {
    return ChoicesField;
  }
  return LIST_ITEM_TYPES.has(schema.items?.type) ? ListField : UnsupportedField;
}
