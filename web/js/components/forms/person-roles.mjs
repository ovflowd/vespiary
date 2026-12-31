import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { isAdmin, mayGrant } from '../../lib/rights.mjs';
import { useResource } from '../../lib/use-resource.mjs';
import { SkeletonText } from '../skeleton.mjs';
import { ErrorNotice } from '../ui/error-notice.mjs';
import { RolePicker } from './role-picker.mjs';

/** @import { Markup } from '../../types.d.ts' */
/** @import { Pick } from './role-picker.mjs' */

/**
 * How to show the projects a person is limited to: those of a group are ids.
 *
 * @param {any} person - The person as loaded, if any
 * @param {any[]} projects - Every project listed
 * @returns {(project: string) => string} The name of one, or what it is
 * stored as when it has none
 */
export const projectNamer = (person, projects) => {
  const names = new Map([
    ...(person?.groups ?? []).flatMap((/** @type {any} */ group) =>
      (group.projectNames ?? []).map(
        (/** @type {string} */ name, /** @type {number} */ index) => [
          group.projects[index],
          name,
        ]
      )
    ),
    ...projects.map(project => [project.id, project.name]),
  ]);

  return project => names.get(project) ?? project;
};

/**
 * Which roles the viewer may not give or take, as the server decides it.
 *
 * @param {any} person - The person as loaded, if editing
 * @param {any[]} projects - Every project listed
 * @returns {(role: any) => boolean} True for one that is not theirs to change
 */
const lockedRoles = (person, projects) => role => {
  const held = person?.groups?.find(
    (/** @type {any} */ item) => item.group === role.id
  );

  if (!held) {
    return ![null, ...projects].some(place => mayGrant(role, place));
  }

  const places = held.projects
    ? held.projects.map((/** @type {string} */ id) => ({ id }))
    : [null];

  return !places.every((/** @type {any} */ place) => mayGrant(role, place));
};

/**
 * The roles to tick, with projects typed by name turned into ids.
 *
 * @param
 * {{ person?: any, projects: any[], value: Pick[], onChange: (value: Pick[]) => void, projectName: (project: string) => string }}
 * props - The person, every project, the ticked roles and the change handler
 * @returns {Markup} The picker, or why the roles did not load
 */
export const Roles = ({ person, projects, value, onChange, projectName }) => {
  const groups = useResource(signal => api.get('/groups', { signal }), []);

  if (!groups.data) {
    return groups.error
      ? html`<${ErrorNotice} error=${groups.error} retry=${groups.reload} />`
      : html`<${SkeletonText} label="Loading roles" />`;
  }

  /**
   * @param {string} project - A project as typed or stored
   * @returns {string} Its id, or what was typed when there is none
   */
  const idOf = project =>
    projects.find(item => item.name === project)?.id ?? project;
  const offered = groups.data.groups.filter(
    (/** @type {any} */ role) =>
      role.id !== 'approver' ||
      person?.groups?.some((/** @type {any} */ item) => item.group === role.id)
  );

  return html`<${RolePicker}
    roles=${offered}
    value=${value}
    onChange=${(/** @type {Pick[]} */ next) =>
      onChange(
        next.map(item => ({
          ...item,
          projects: item.projects && item.projects.map(idOf),
        }))
      )}
    locked=${isAdmin() ? undefined : lockedRoles(person, projects)}
    places=${{ name: projectName, suggestions: projects.map(item => item.name) }}
  />`;
};
