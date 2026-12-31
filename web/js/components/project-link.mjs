import { html } from '../lib/html.mjs';
import { sourceIcon } from '../lib/project-sources.mjs';
import { inProjects, rights } from '../lib/rights.mjs';
import { href } from '../lib/router.mjs';
import { IntegrationIcon } from './integration-icon.mjs';
import { TruncatedText } from './truncated-text.mjs';

/** @import { Markup } from '../types.d.ts' */
/** @typedef {{id:string,name:string,source:string,sourceKind:string,defaultBranch?:string|null,commitRoot?:string|null}} Project */

/**
 * Link only a current, readable project. A historical name alone is not
 * enough to identify it since names can be reused.
 * @param {{project?:Project|null, fallback?:string, icon?:string, newTab?:boolean, onClick?:()=>void}} props - Resolved project, original reference and whether to keep this page
 * @returns {Markup} Project name with its source icon, or plain text
 */
export const ProjectLink = ({ project, fallback, icon, newTab, onClick }) => {
  const current = rights.value;
  if (!project?.id || (!current.admin && !inProjects(current, project))) {
    const name = fallback ?? project?.name ?? '';
    return html`<${TruncatedText} text=${name}><span>${name}</span><//>`;
  }
  return html`<${TruncatedText}
    composite
    text=${project.name}
    detail=${project.source}
  >
    <a
      class="project-link"
      href=${href(`/projects?project=${encodeURIComponent(project.id)}`)}
      target=${newTab ? '_blank' : undefined}
      rel=${newTab ? 'noopener' : undefined}
      onClick=${onClick}
    >
      <${IntegrationIcon}
        kind=${icon || sourceIcon(project) || 'git'}
        size="small"
      />
      <span class="truncate">${project.name}</span>
    </a>
  <//>`;
};
