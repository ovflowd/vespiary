import { GROUP_HINTS } from '../../lib/constants.mjs';
import { html } from '../../lib/html.mjs';
import { ChipsField } from '../chips-field.mjs';
import { CheckField } from '../fields/check-field.mjs';
import { Fieldset } from '../fields/fieldset.mjs';

/** @import { Markup } from '../../types.d.ts' */

/** @typedef {{id: string, name: string, permissions?: string[]}} Role */

/**
 * A role somebody has, everywhere or in some projects.
 *
 * @typedef {{group: string, projects: string[] | null}} Pick
 */

/**
 * @typedef {object} Places
 * @property {(project: string) => string} name - How a project shows
 * @property {string[]} suggestions - Project names to offer
 */

/**
 * @param {Role} role - A role
 * @returns {string} What it gives
 */
const hintOf = role =>
  GROUP_HINTS[role.id] ??
  (role.permissions
    ? `A group of your own: ${role.permissions.join(', ') || 'read only'}.`
    : 'A group of your own.');

/**
 * @param {Role} role - A role
 * @param {Pick | undefined} picked - What somebody has of it
 * @param {Places | undefined} places - How projects show
 * @returns {string} The hint of one the viewer may not change
 */
const fixedHint = (role, picked, places) => {
  const where =
    places && picked?.projects
      ? ` In ${picked.projects.map(places.name).join(', ')}.`
      : '';

  return `${hintOf(role)}${where} Only an owner can change it.`;
};

/**
 * One checkbox per role, each saying what it gives, and under a ticked one the
 * projects it is limited to, when the caller picks them.
 *
 * @param
 * {{ roles: Role[], value: Pick[], onChange: (value: Pick[]) => void, locked?: (role: Role) => boolean, places?: Places, legend?: string }}
 * props - The roles offered, those ticked, the change handler, which the
 * viewer may not change and how to choose projects
 * @returns {Markup} The fieldset
 */
export const RolePicker = ({
  roles,
  value,
  onChange,
  locked = () => false,
  places,
  legend = 'Roles',
}) =>
  html`<${Fieldset} legend=${legend}>
    ${roles.map(role => {
      const picked = value.find(item => item.group === role.id);
      const fixed = locked(role);

      return html`<${CheckField}
          key=${role.id}
          label=${role.name}
          checked=${Boolean(picked)}
          disabled=${fixed}
          hint=${fixed ? fixedHint(role, picked, places) : hintOf(role)}
          onChange=${(/** @type {boolean} */ on) =>
            onChange(
              on
                ? [...value, { group: role.id, projects: null }]
                : value.filter(item => item.group !== role.id)
            )}
        />
        ${
          places &&
          picked &&
          !fixed &&
          html`<${ChipsField}
            key=${`${role.id}-projects`}
            label=${`Projects for ${role.name}`}
            values=${picked.projects ?? []}
            onChange=${(/** @type {string[]} */ projects) =>
              onChange(
                value.map(item =>
                  item.group === role.id
                    ? { ...item, projects: projects.length ? projects : null }
                    : item
                )
              )}
            display=${places.name}
            name=${places.name}
            suggestions=${places.suggestions}
            placeholder="project name"
            hint="Empty means every project."
          />`
        }`;
    })}
  <//>`;
