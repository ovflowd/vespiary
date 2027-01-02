import { html } from '../lib/html.mjs';
import { CheckField } from './fields/check-field.mjs';

export const GROUPS = [
  [
    'code',
    'Code',
    'Browse repository files and fetch branches',
    'Push branches and update repository files',
  ],
  [
    'issues',
    'Issues',
    'Read issues, labels and milestones',
    'Create and update issues, labels and milestones',
  ],
  [
    'projects',
    'Projects and boards',
    'Read projects, issue boards or milestones',
    'Update projects, issue boards or milestones',
  ],
  [
    'pulls',
    'Pull requests',
    'Read pull or merge requests and reviews',
    'Open, review and merge requests',
  ],
  ['ci', 'CI', 'Read checks, workflow runs and pipelines'],
  [
    'webhooks',
    'Webhooks',
    'List repository webhooks',
    'Manage repository webhooks',
  ],
  ['profile', 'Profile', 'Identify the account and list its organizations'],
  ['packages', 'Packages', 'Read package metadata'],
];

/** @import { Markup } from '../types.d.ts' */
/** @typedef {Record<string, 'read'|'write'|undefined>} Selection */

/**
 * Select the host capabilities of either preset.
 * @param {boolean} write - Full lifecycle, including supported writes
 * @returns {Selection} Default permissions
 */
export const permissionPreset = write =>
  Object.fromEntries(
    GROUPS.filter(([id]) => id !== 'packages').map(([id, , , description]) => [
      id,
      write && description ? 'write' : 'read',
    ])
  );

/**
 * Choose access and explain the actions each group permits.
 * @param {{value:Selection,onChange:(value:Selection)=>void, unavailable?:string[],github?:boolean}} props - Current selection
 * @returns {Markup} Capability controls
 */
export const GitPermissionPicker = ({
  value,
  onChange,
  unavailable = [],
  github = false,
}) =>
  html` <fieldset class="stack">
    <legend>What Vespiary will be able to do</legend>
    <div class="row control-row wrap">
      <button type="button" onClick=${() => onChange(permissionPreset(true))}>
        Full development lifecycle
      </button>
      <button type="button" onClick=${() => onChange(permissionPreset(false))}>
        Read only
      </button>
    </div>
    ${GROUPS.filter(([id]) => !unavailable.includes(id)).map(
      ([
        id,
        title,
        read,
        write = github && id === 'ci'
          ? 'Cancel queued and running GitHub Actions workflows for replaced job and candidate commits'
          : undefined,
      ]) =>
        html` <div class="stack" key=${id}>
          <${CheckField}
            label=${title}
            hint=${read}
            checked=${Boolean(value[id])}
            onChange=${(/** @type {boolean} */ enabled) => onChange({ ...value, [id]: enabled ? 'read' : undefined })}
          />
          ${
            write && value[id]
              ? html`<${CheckField}
                  label=${`Allow write access for ${title}`}
                  hint=${write}
                  checked=${value[id] === 'write'}
                  onChange=${(/** @type {boolean} */ enabled) => onChange({ ...value, [id]: enabled ? 'write' : 'read' })}
                />`
              : null
          }
        </div>`
    )}
  </fieldset>`;
