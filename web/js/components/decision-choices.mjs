import { useLayoutEffect, useRef, useState } from 'preact/hooks';

import {
  actionDescription,
  mayChoose,
  needsNote,
  optionLabel,
} from '../lib/decision-options.mjs';
import { html } from '../lib/html.mjs';
import { FROM_ORCHESTRATOR } from '../lib/landing-change.mjs';
import { usePrefixedId } from '../lib/use-prefixed-id.mjs';
import { ActionButton } from './buttons/action-button.mjs';
import { Icon } from './icons.mjs';
import { SplitButton } from './split-button.mjs';
import { Badge } from './ui/badge.mjs';

/** @import { DecisionDetail, DecisionOption } from '../lib/decision-options.mjs' */
/** @import { Markup } from '../types.d.ts' */

/** What a choice is called, how it is marked and what it does.
 * @param {{detail:DecisionDetail, option:DecisionOption, label:string, id:string}} props - The choice, its name in words and the ids a control refers to
 * @returns {Markup} Markup for the description.
 */
const Choice = ({ detail, option, label, id }) =>
  html`<span class="decision-choice-text">
    <span class="row">
      <strong id=${`${id}-name`}
        >${option.action?.type === 'land' && html`<${Icon} name="git-merge" /> `}${label}</strong
      >
      ${detail.default === option.label && html`<${Badge} plain>Default<//>`}
      ${detail.recommendation === option.label && html`<${Badge} plain>Recommended<//>`}
    </span>
    <span id=${`${id}-effect`}>
      <span class="small">${option.consequence}</span>
      ${actionDescription(option.action) && html`<span class="small muted">${actionDescription(option.action)}</span>`}
    </span>
  </span>`;

/** The choices as radio buttons, each with what it does.
 * @param {{detail:DecisionDetail, quoted:boolean, picked?:DecisionOption, open:(option:DecisionOption)=>boolean, onPick:(label:string)=>void}} props - The request, the picked choice, which this person may pick and what picks one
 * @returns {Markup} Markup for the fieldset.
 */
const Choices = ({ detail, quoted, picked, open, onPick }) => {
  const id = usePrefixedId('choice');
  return html`<fieldset class="decision-choices">
    <legend>Choose one</legend>
    ${quoted && html`<p class="eyebrow">${FROM_ORCHESTRATOR}</p>`}
    ${detail.options.map(
      (option, index) =>
        html`<label class="decision-choice" key=${option.label}>
          <input
            type="radio"
            name=${id}
            required
            disabled=${!open(option)}
            checked=${picked === option}
            aria-labelledby=${`${id}-${index}-name`}
            aria-describedby=${`${id}-${index}-effect`}
            onChange=${() => onPick(option.label)}
          />
          <${Choice}
            detail=${detail}
            option=${option}
            label=${optionLabel(option, quoted)}
            id=${`${id}-${index}`}
          />
        </label>`
    )}
  </fieldset>`;
};

/** The list's way on: without a note, or with one to write first. A choice
 * that needs its note goes straight to writing it.
 * @param {{denied?:string|null, required:boolean, go:(withNote:boolean)=>Promise<void>}} props - Why this person cannot continue, whether the picked choice needs a note and what continues
 * @returns {Markup} Markup for the button.
 */
const Continue = ({ denied, required, go }) => {
  if (denied || required) {
    return html`<${ActionButton}
      class="primary small"
      denied=${denied}
      opensDialog
      onClick=${() => go(required)}
      >Continue<//
    >`;
  }
  return html`<${SplitButton}
    label="Continue"
    menuLabel="More ways to continue"
    variant="primary"
    small
    onClick=${() => go(false)}
    menu=${html`<button
      type="button"
      class="small ghost"
      onClick=${() => go(true)}
    >
      Continue with a note
    </button>`}
    >Continue<//
  >`;
};

/**
 * The choices to pick one from and one button, which leads to the
 * confirmation.
 *
 * @param {{detail:DecisionDetail, quoted:boolean, choose:(option:DecisionOption)=>Promise<void>, write:(option:DecisionOption)=>void, mine?:(option:DecisionOption)=>boolean, denied?:string|null, landingDenied?:string}} props - The request, what sends a choice, what opens its note and what this person may pick
 * @returns {Markup} Markup for the form.
 */
export const ChoiceForm = ({
  detail,
  quoted,
  choose,
  write,
  mine,
  denied,
  landingDenied,
}) => {
  const form = useRef(/** @type {HTMLFormElement|null} */ (null));
  const [picked, setPicked] = useState('');
  /** @param {DecisionOption} choice - A choice
   * @returns {boolean} Whether this person may pick it */
  const open = choice =>
    !denied &&
    (mine?.(choice) ?? true) &&
    mayChoose(landingDenied, choice.action?.type);
  const option = detail.options.find(o => o.label === picked && open(o));
  /** Ask the browser to point at what is missing, else go on.
   * @param {boolean} withNote - Whether to write a note first */
  const go = async withNote => {
    if (!form.current?.reportValidity() || !option) {
      return;
    }
    if (withNote) {
      write(option);
    } else {
      await choose(option);
    }
  };
  return html`<form
    ref=${form}
    class="decision-form"
    onSubmit=${(/** @type {Event} */ event) => event.preventDefault()}
  >
    <${Choices}
      detail=${detail}
      quoted=${quoted}
      picked=${option}
      open=${open}
      onPick=${setPicked}
    />
    ${
      (denied || detail.options.some(open)) &&
      html`<div class="actions control-row" data-size="small">
        <${Continue}
          denied=${denied}
          required=${!!option && needsNote(option)}
          go=${go}
        />
      </div>`
    }
  </form>`;
};

/** Opens the request at its list of choices.
 * @param {{of:string, expanded:boolean, onOpen:()=>void, hasNote:boolean, denied?:string|null, dismiss?:Markup|null}} props - The request, whether it is open already, what opens it and what closes it unanswered
 * @returns {Markup} Markup for the buttons, or no content when there are none.
 */
export const ChooseButton = ({
  of,
  expanded,
  onOpen,
  hasNote,
  denied,
  dismiss,
}) =>
  (!expanded || dismiss) &&
  html`<div class="row approval-actions control-row" data-size="small">
    ${!expanded && hasNote && html`<span class="small">Note attached</span>`}
    ${
      !expanded &&
      html`<${ActionButton}
        class="small icon ghost"
        label=${`Choose ${of}`}
        title="Choose"
        denied=${denied}
        onClick=${onOpen}
        ><${Icon} name="tasks"
      /><//>`
    }
    ${dismiss}
  </div>`;

/** Opens a request at its list of choices, the keyboard on the first one.
 * @param {boolean} opened - Whether the request is open
 * @param {() => void} toggle - Opens or closes it
 * @returns {{body:{current:HTMLDivElement|null}, openList:() => void}} Where the
 * list goes and what opens it
 */
export const useChoiceList = (opened, toggle) => {
  const body = useRef(/** @type {HTMLDivElement|null} */ (null));
  const [wanted, setWanted] = useState(false);
  useLayoutEffect(() => {
    if (wanted && opened) {
      body.current
        ?.querySelector(
          /** @type {'input'} */ ('input[type="radio"]:not(:disabled)')
        )
        ?.focus();
      setWanted(false);
    }
  }, [wanted, opened]);
  /** Show the list and put the keyboard on it. */
  const openList = () => {
    if (!opened) {
      toggle();
    }
    setWanted(true);
  };
  return { body, openList };
};
