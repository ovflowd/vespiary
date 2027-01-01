import { plural } from '../lib/format.mjs';
import { html } from '../lib/html.mjs';
import { Badge } from './ui/badge.mjs';

/** @import { Markup, Tone } from '../types.d.ts' */
/** @import { CheckPlanShown } from '../check-types.d.ts' */

/** Checks of one kind named in the detail. */
const NAMED = 6;
/** Results below which a check counts as not measured, as the queue counts it. */
const TRIED_MIN = 10;
/** Below this share that held, in percent, the badge warns. */
const SURE_MIN = 90;

/** @param {NonNullable<CheckPlanShown['left'][number]['proof']>} proof - Of one check
 * @returns {string} What the history says, as a count */
const proofText = ({ held, tried }) =>
  tried < TRIED_MIN
    ? `not measured yet (${tried} of ${TRIED_MIN})`
    : `right ${held} of ${tried} times`;

/** @param {CheckPlanShown['left'][number]} item - A left-out check with a count
 * @returns {number} Lower the less is known: below nothing while not measured */
function rankOf({ proof }) {
  const { held, tried } = /** @type {NonNullable<typeof proof>} */ (proof);
  return tried < TRIED_MIN ? tried - TRIED_MIN : held / tried;
}

/** A check that is not measured comes before any that is.
 * @param {CheckPlanShown['left']} left - What was left out
 * @returns {CheckPlanShown['left'][number]|undefined} The one the history says
 * the least for, none for a plan without counts */
const weakestOf = left =>
  left.filter(item => item.proof).toSorted((a, b) => rankOf(a) - rankOf(b))[0];

/** @param {CheckPlanShown['left'][number]} item - A check that could be left out
 * @param {boolean} [followed] - Whether the check jobs went by the plan
 * @returns {string} How, and on whose word */
const leftLine = ({ name, how, files, sure, text, stopped, proof }, followed) =>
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
    proof && proofText(proof),
  ]
    .filter(part => typeof part === 'string' && part !== '')
    // A reason can end its own sentence.
    .map(part => String(part).replace(/\.$/, ''))
    .join('. ');

/** @param {string[]} lines - All of them
 * @returns {string[]} The first ones, and how many more there are */
const first = lines =>
  lines.length > NAMED
    ? [...lines.slice(0, NAMED), `and ${lines.length - NAMED} more`]
    : lines;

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
  const { left, kept, wrong } = plan;
  if (wrong?.length) {
    return { label: 'Left-out check failed', tone: 'danger' };
  }
  if (left.length) {
    const proof = weakestOf(left)?.proof;
    const low =
      proof &&
      proof.tried >= TRIED_MIN &&
      100 * proof.held < SURE_MIN * proof.tried;
    return {
      label: [countOf(plan), proof && proofText(proof)]
        .filter(Boolean)
        .join(' · '),
      tone: low ? 'warn' : 'neutral',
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
  const weakest = weakestOf(plan.left);
  const lines = [
    plan.wrong?.length &&
      `Failed although the plan left it out: ${plan.wrong.join(', ')}`,
    ...first(plan.left.map(item => leftLine(item, plan.followed))),
    ...first(plan.kept.map(({ name, why }) => `${name} runs: ${why}`)),
    plan.left.length > 1 && weakest && `Least proven: ${weakest.name}`,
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
