import { html } from '../../lib/html.mjs';
import { TextField } from '../fields.mjs';
import { IssuePicker } from '../reference-picker.mjs';

/**
 * Include optional grouping and canonical issue URLs in the queue request.
 * @param {Record<string,string>} draft - Form fields
 * @param {import('../../lib/references.d.ts').Reference[]} issues - Selected issues
 */
export const linkFields = (draft, issues) => {
  const board = draft.board.trim();
  const milestone = draft.milestone.trim();
  return board || milestone || issues.length
    ? {
        links: {
          issues: issues.map(item => item.url),
          board: board || undefined,
          milestone: milestone || undefined,
        },
      }
    : {};
};

/**
 * Collect issue associations and optional board or milestone grouping.
 * @param {{draft:Record<string,string>,set:(key:string)=>(value:string)=>void,form:{issues:import('../../lib/references.d.ts').Reference[],setIssues:(items:import('../../lib/references.d.ts').Reference[])=>void}}} props - Link fields
 */
export const JobLinkFields = ({
  draft,
  set,
  form: { issues, setIssues },
}) => html`
  <${IssuePicker}
    key=${draft.project}
    project=${draft.project}
    selected=${issues}
    onPick=${setIssues}
  />
  <div class="form-grid">
    <${TextField}
      label="Board (optional)"
      value=${draft.board}
      onInput=${set('board')}
    />
    <${TextField}
      label="Milestone (optional)"
      value=${draft.milestone}
      onInput=${set('milestone')}
    />
  </div>
`;
