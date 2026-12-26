import { html } from '../../lib/html.mjs';
import { TextField } from '../fields/text-field.mjs';
import { IssuePicker } from '../reference-picker.mjs';

/** @import { Markup } from '../../types.d.ts' */
/** @import { Reference } from '../../lib/references.d.ts' */

/**
 * Include optional grouping and canonical issue URLs in the queue request.
 * @param {Record<string,string>} draft - Form fields
 * @param {Reference[]} issues - Selected issues
 * @returns {{ links: { issues: string[]; board: string | undefined; milestone: string | undefined } } | { links?: undefined }} Include optional grouping and canonical issue URLs in the queue request.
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
 * @param {{draft:Record<string,string>,set:(key:string)=>(value:string)=>void,form:{issues:Reference[],setIssues:(items:Reference[])=>void}}} props - Link fields
 * @returns {Markup} Markup for “Board (optional)”.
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
