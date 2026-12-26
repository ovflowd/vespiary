import { Badge } from '../../components/ui/badge.mjs';
import { clusterPush, CLUSTER_PUSH_NOTE } from '../../lib/branch-push.mjs';
import { DASH } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { isFileProject } from '../../lib/project-sources.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * What is set for a project beyond its source.
 *
 * @param {{ project: any }} props - The project
 * @returns {Markup} The table cell
 */
export const OptionsCell = ({ project }) => {
  const cluster = clusterPush(project.sourceKind);
  const options = [
    (project.pushBranches || cluster) &&
      html`<${Badge} tone="info" plain
        >${cluster ? CLUSTER_PUSH_NOTE : 'Pushes branches'}<//
      >`,
    !project.pushBranches &&
      !cluster &&
      !isFileProject(project) &&
      html`<${Badge}
        plain
        detail="Branches stay local. Pushing is off by default without verified write access."
        >No push<//
      >`,
    project.setupCommand &&
      html`<${Badge} plain detail=${html`<code>${project.setupCommand}</code>`}
        >Setup command<//
      >`,
    ...project.labels.map(
      (/** @type {string} */ label) => html`<${Badge} plain>${label}<//>`
    ),
  ].filter(Boolean);
  return html`<td data-label="Options">
    ${options.length ? html`<div class="row control-row">${options}</div>` : DASH}
  </td>`;
};
