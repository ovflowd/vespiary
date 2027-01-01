import { classes, html } from '../lib/html.mjs';
import { reasonFor } from './approval-refusals.mjs';
import { ActionButton } from './buttons/action-button.mjs';
import { Icon } from './icons.mjs';
import { SplitButton } from './split-button.mjs';

/** @import { Markup } from '../types.d.ts' */
/** @import { Decision } from './approval-card.mjs' */
/** @import { Refusals } from './approval-refusals.mjs' */

/** The colours of the answers of the request that is open. In a list every
 * answer is a plain button.
 * @type {Partial<Record<Decision, string>>} */
export const ANSWER_LOOKS = {
  approve: 'primary',
  deny: 'danger',
  land: 'danger',
};

/** @typedef {[Decision, string, string, string?]} Answer - Command, label, effect and the icon of its menu row */

/** The answers to a review loop, the one the row shows first.
 * @param {string[]} choices - What the loop offers
 * @returns {Answer[]} Those answers
 */
export const reviewAnswers = choices => {
  /** @type {[boolean, Answer][]} */
  const offered = [
    [
      choices.includes('another'),
      [
        'approve',
        'Another round',
        'Queue one more review round for this commit',
        'rerun',
      ],
    ],
    [
      choices.includes('three'),
      ['three', 'Three more rounds', 'Allow three additional rounds', 'rerun'],
    ],
    [
      choices.includes('sweep'),
      ['sweep', 'Class sweep', 'Authorize a class sweep', 'layers'],
    ],
    [
      choices.includes('land'),
      [
        'land',
        'Accept findings',
        'Confirm with a passkey to file follow-ups and queue this commit for checks.',
        'git-merge',
      ],
    ],
    [
      true,
      [
        'deny',
        'Cancel loop',
        'Stop the review loop without landing',
        'circleStop',
      ],
    ],
  ];
  return offered.filter(([shown]) => shown).map(([, answer]) => answer);
};

/** A review loop has more answers than a row holds: one is a button, the
 * others are in its menu, each by name.
 * @param {{answers:Answer[], main:boolean, refused:Refusals, onDecide:((decision:Decision)=>void)|undefined}} props - The answers, whether the request is open and why any is off
 * @returns {Markup} Markup for the control.
 */
export const ReviewAnswers = ({ answers, main, refused, onDecide }) => {
  const [[decision, label, help, primaryIcon], ...rest] = answers;
  const reason = reasonFor(decision, refused);
  const look = main ? ANSWER_LOOKS[decision] : undefined;
  if (!rest.length) {
    return html`<${ActionButton}
      class=${classes('small', look)}
      denied=${reason}
      opensDialog
      title=${help}
      onClick=${() => onDecide?.(decision)}
      >${primaryIcon === 'git-merge' && html`<${Icon} name=${primaryIcon} />`}${label}<//
    >`;
  }
  return html`<${SplitButton}
    small
    variant=${look}
    label=${label}
    menuLabel="Other answers"
    title=${help}
    denied=${reason}
    onClick=${() => onDecide?.(decision)}
    menu=${rest.map(
      ([other, name, effect, icon]) =>
        html`<${ActionButton}
          key=${other}
          class="small ghost"
          denied=${reasonFor(other, refused)}
          opensDialog
          title=${effect}
          onClick=${() => onDecide?.(other)}
          ><${Icon} name=${icon} />${name}<//
        >`
    )}
    >${primaryIcon === 'git-merge' && html`<${Icon} name=${primaryIcon} />`}${label}<//
  >`;
};
