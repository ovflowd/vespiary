import { ActionMenu } from '../../components/action-menu.mjs';
import { ActionButton } from '../../components/buttons/action-button.mjs';
import { Icon } from '../../components/icons.mjs';
import { RowAction } from '../../components/row-actions.mjs';
import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { isFileProject } from '../../lib/project-sources.mjs';
import { may } from '../../lib/rights.mjs';
import { setQuery } from '../../lib/router.mjs';
import { toast } from '../../lib/toast.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * Pulls a file project's snapshot now and says what changed.
 *
 * @param {any} project - A file project
 * @returns {Promise<void>}
 */
const pullProject = async project => {
  const { snapshot } = await api.post(
    `/projects/${encodeURIComponent(project.id)}/pull`,
    {}
  );

  toast(
    `${project.name}: ${snapshot.files} files, ${snapshot.changed ? 'new snapshot' : 'unchanged'}${snapshot.skipped.length ? `, ${snapshot.skipped.length} skipped` : ''}.`,
    'ok'
  );
};

export const pull = {
  label: 'Pull now',
  icon: 'download',
  eligible: isFileProject,
  apply: pullProject,
};

/**
 * What the viewer may do with a project: editing it, pulling a file project's
 * snapshot and removing it.
 *
 * @param
 * {{ project: any, onEdit: (project: any) => void, onRemove: (project: any) => Promise<void> }}
 * props - The project, and its edit and remove actions
 * @returns {Markup} The buttons
 */
export const ProjectActions = ({ project, onEdit, onRemove }) => {
  const manages = may('manage', project);
  const pulls = isFileProject(project) && may('steer', project);
  const removes = may('own', project);

  return html`${
    manages &&
    html`<${RowAction}
      label=${`Edit ${project.name}`}
      title="Edit"
      icon="edit"
      opensDialog
      onClick=${() => onEdit(project)}
    />`
  }
  ${
    (manages || pulls || removes) &&
    html`<${ActionMenu} label=${`More actions for ${project.name}`}>
      ${
        manages &&
        html`<${ActionButton}
          class="small ghost"
          label=${`Members of ${project.name}`}
          opensDialog
          onClick=${() => setQuery({ members: project.id })}
          ><${Icon} name="people" />Members<//
        >`
      }
      ${
        pulls &&
        html`<${ActionButton}
          class="small ghost"
          label=${`Pull ${project.name} now`}
          onClick=${() => pullProject(project)}
          ><${Icon} name="download" />Pull now<//
        >`
      }
      ${
        removes &&
        html`<${ActionButton}
          class="small ghost danger"
          label=${`Remove ${project.name}`}
          opensDialog
          onClick=${() => onRemove(project)}
          ><${Icon} name="trash" />Remove<//
        >`
      }
    <//>`
  }`;
};
