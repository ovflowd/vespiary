import { plural } from '../lib/format.mjs';
import { html } from '../lib/html.mjs';
import { Badge } from './ui/badge.mjs';

/** @import { Markup, Tone } from '../types.d.ts' */
/** @import { CheckPlanShown } from '../check-types.d.ts' */

/** Checks of one kind named in the detail. */
const NAMED = 6;
/** Earlier plans with a result before they limit the number, as the queue
 * counts it. */
const TRIED_MIN = 10;
/** Below this the badge warns. */
const SURE_MIN = 90;

/** @param {CheckPlanShown['left'][number]} item - A check that could be left out
 * @param {boolean} [followed] - Whether the check jobs went by the plan
 * @returns {string} How, and on whose word */
const leftLine = ({ name, how, files, sure, text, stopped }, followed) =>
  [
    `${name}: ${
      {
        skip: 'left out',
        only: `${followed ? 'runs whole, though it needs ' : ''}only ${plural(files?.length ?? 0, 'test file')}`,
        later: 'after landing, as set',
      }[how]
    }${sure === null ? '' : `, reviewer ${sure} % sure`}`,
    text,
    stopped > 0 && `It stopped ${plural(stopped, 'change')} before`,
  ]
    .filter(Boolean)
    .join('. ');

/** @param {string[]} lines - All of them
 * @returns {string[]} The first ones, and how many more there are */
const first = lines =>
  lines.length > NAMED
    ? [...lines.slice(0, NAMED), `and ${lines.length - NAMED} more`]
    : lines;

/** @param {CheckPlanShown} plan - With something left out
 * @returns {string|false} How far the number can be trusted */
const basis = ({ sure, held, tried }) =>
  sure !== null &&
  (tried < TRIED_MIN
    ? `An estimate: too few earlier plans have a result to check it (${tried} of ${TRIED_MIN})`
    : `${held} of ${tried} earlier plans held`);

/** @param {CheckPlanShown} plan - Of one candidate
 * @returns {string} What the badge starts with */
function countOf({ left, of, followed }) {
  if (!followed) {
    return `Would leave out ${left.length} of ${of} checks`;
  }
  const out = left.filter(item => item.how !== 'only');
  return out.length
    ? `Left out ${out.length} of ${of} checks`
    : 'Ran every check';
}

/** @param {CheckPlanShown} plan - Of one candidate
 * @returns {{label:string,tone:Tone}|undefined} What the badge says */
function summaryOf(plan) {
  const { left, kept, sure, wrong } = plan;
  if (wrong?.length) {
    return { label: 'Left-out check failed', tone: 'danger' };
  }
  if (left.length) {
    const estimate = sure === null ? '' : ` · ${sure} %`;
    return {
      label: `${countOf(plan)}${estimate}`,
      tone: sure !== null && sure < SURE_MIN ? 'warn' : 'neutral',
    };
  }
  return kept.length
    ? { label: 'Would run every check', tone: 'neutral' }
    : undefined;
}

/** @param {CheckPlanShown} plan - Of one candidate
 * @returns {string} What the queue did with the plan */
function doneWith({ followed, off }) {
  if (followed) {
    return 'What was left out runs after landing';
  }
  return off
    ? 'Two left-out checks failed, so the queue runs every check until the list of steps changes'
    : 'Only shown: the queue runs every check';
}

/** What the queue did without for one change, or could have.
 * @param {{plan?:CheckPlanShown,candidate?:string}} props - Of a queue entry; a
 * plan of another candidate says nothing
 * @returns {Markup} A badge with its reasons, or nothing */
export const CheckPlan = ({ plan, candidate }) => {
  if (!plan || plan.candidate !== candidate) {
    return null;
  }
  const summary = summaryOf(plan);
  if (!summary) {
    return null;
  }
  const lines = [
    plan.wrong?.length &&
      `Failed although the plan left it out: ${plan.wrong.join(', ')}`,
    ...first(plan.left.map(item => leftLine(item, plan.followed))),
    ...first(plan.kept.map(({ name, why }) => `${name} runs: ${why}`)),
    plan.left.length > 0 && basis(plan),
    doneWith(plan),
  ].filter(Boolean);
  return html`<div class="check-plan small">
    <${Badge}
      tone=${summary.tone}
      focusable
      detail=${lines.map((line, i) => html`${i > 0 && html`<br />`}${line}`)}
      >${summary.label}<//
    >
  </div>`;
};
