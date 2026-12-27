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
import { Badge } from './ui/badge.mjs';

/** @import { DecisionDetail, DecisionOption } from '../lib/decision-options.mjs' */
/** @import { Markup } from '../types.d.ts' */

/**
 * @param {{note:string, onInput:(note:string)=>void, required?:boolean}} props - The note, and whether the picked choice needs one
 * @returns {Markup} Markup for the field.
 */
export const Note = ({ note, onInput, required = false }) => {
  const id = usePrefixedId('decision-note');
  const field = useRef(/** @type {HTMLTextAreaElement|null} */ (null));
  // `required` alone would take a note of spaces.
  useLayoutEffect(() => {
    field.current?.setCustomValidity(
      required && !note.trim() ? 'Write the note for this choice.' : ''
    );
  }, [note, required]);
  return html`<div class="field">
    <label for=${id}>Note (${required ? 'required' : 'optional'})</label>
    <textarea
      id=${id}
      ref=${field}
      rows="2"
      maxlength="4000"
      required=${required}
      value=${note}
      onInput=${(/** @type {Event} */ event) => onInput(/** @type {HTMLTextAreaElement} */ (event.currentTarget).value)}
    ></textarea>
  </div>`;
};

/** What a choice is called, how it is marked and what it does.
 * @param {{detail:DecisionDetail, option:DecisionOption, label:string, id:string}} props - The choice, its name in words and the ids a control refers to
 * @returns {Markup} Markup for the description.
 */
const Choice = ({ detail, option, label, id }) =>
  html`<span class="decision-choice-text">
    <span class="row">
      <strong id=${`${id}-name`}>${label}</strong>
      ${detail.default === option.label && html`<${Badge} plain>Default<//>`}
      ${detail.recommendation === option.label && html`<${Badge} plain>Recommended<//>`}
    </span>
    <span id=${`${id}-effect`}>
      <span class="small">${option.consequence}</span>
      ${actionDescription(option.action) && html`<span class="small muted">${actionDescription(option.action)}</span>`}
    </span>
  </span>`;

/**
 * @param {{detail:DecisionDetail,quoted:boolean}} props - Effects of each available choice, and whether the orchestrator worded them
 * @returns {Markup} Markup for the list of consequences.
 */
export const Consequences = ({ detail, quoted }) => {
  const id = usePrefixedId('choice');
  return html`<div>
    ${quoted && html`<p class="eyebrow">${FROM_ORCHESTRATOR}</p>`}
    <ul class="stack decision-text">
      ${detail.options.map(
        (option, index) =>
          html`<li key=${option.label}>
            <${Choice}
              detail=${detail}
              option=${option}
              label=${option.label}
              id=${`${id}-${index}`}
            />
          </li>`
      )}
    </ul>
  </div>`;
};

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

/**
 * The choices to pick one from, the note beside them and one button, which
 * leads to the confirmation.
 *
 * @param {{detail:DecisionDetail, quoted:boolean, note:string, onNote:(note:string)=>void, choose:(option:DecisionOption)=>Promise<void>, denied?:string|null, landingDenied?:string}} props - The request, the draft note and what this person may pick
 * @returns {Markup} Markup for the form.
 */
export const ChoiceForm = ({
  detail,
  quoted,
  note,
  onNote,
  choose,
  denied,
  landingDenied,
}) => {
  const form = useRef(/** @type {HTMLFormElement|null} */ (null));
  const [picked, setPicked] = useState('');
  /** @param {DecisionOption} option - A choice
   * @returns {boolean} Whether this person may pick it */
  const open = ({ action }) =>
    !denied && mayChoose(landingDenied, action?.type);
  const option = detail.options.find(o => o.label === picked && open(o));
  /** Ask the browser to point at what is missing, else go on. */
  const submit = async () => {
    if (form.current?.reportValidity() && option) {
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
    <div class="stack">
      ${detail.options.some(open) && html`<${Note} note=${note} onInput=${onNote} required=${!!option && needsNote(option)} />`}
      <div class="actions">
        <${ActionButton}
          class="primary"
          denied=${denied}
          opensDialog
          onClick=${submit}
          >Continue<//
        >
      </div>
    </div>
  </form>`;
};

/** Opens the request at its list of choices.
 * @param {{of:string, expanded:boolean, onOpen:()=>void, hasNote:boolean, denied?:string|null}} props - The request, whether it is open already and what opens it
 * @returns {Markup} Markup for the button, or no content once the list shows.
 */
export const ChooseButton = ({ of, expanded, onOpen, hasNote, denied }) =>
  !expanded &&
  html`<div class="row approval-actions control-row" data-size="small">
    ${hasNote && html`<span class="small">Note attached</span>`}
    <${ActionButton}
      class="small"
      label=${`Choose ${of}`}
      denied=${denied}
      onClick=${onOpen}
      >Choose<//
    >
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
