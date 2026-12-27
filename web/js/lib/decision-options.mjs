import { NOTE_CHOICE } from './constants.mjs';

/** @import { Proposal } from '../components/channels/channel-proposal.mjs' */
/** @import { ProposedChecks } from '../components/checks-proposal.mjs' */
/** @typedef {{label:string, consequence:string, action?:{type:string, connection?:string, integration?:string, workItem?:string, job?:string, sha?:string, target?:{provider:string,model?:string}} & Proposal & ProposedChecks}} DecisionOption */
/** @typedef {{context:string, options:DecisionOption[], recommendation?:string, default?:string, choice?:string,note?:string,detected?:boolean,landing?:object}} DecisionDetail */

/** @param {DecisionOption['action']} action - Action behind a choice
 * @returns {boolean} Whether it opens a dialog that has to be finished first */
export const opensOwnerDialog = action =>
  ['reauthorize', 'accept_terms', 'connect_channel'].includes(
    action?.type ?? ''
  );

/**
 * @param {DecisionOption['action']} action - Daemon action behind a choice
 * @returns {string} A human-readable description of the operation the choice triggers.
 */
export const actionDescription = action => {
  switch (action?.type) {
    case 'extend_review_cap':
      return `Adds one review round to ${action.workItem}.`;
    case 'cancel_review':
      return `Stops the review series for ${action.workItem}.`;
    case 'cancel':
      return `Cancels job ${action.job}.`;
    case 'resume':
      return `Queues job ${action.job} again.`;
    case 'set_model':
      return `Changes job ${action.job} to ${action.target?.provider}${action.target?.model ? ` / ${action.target.model}` : ''}.`;
    case 'land':
      return `Authorizes tested commit ${action.sha}.`;
    case 'reauthorize':
      return 'Opens the account credential dialog.';
    case 'accept_terms':
      return 'Opens the integration terms dialog.';
    default:
      return '';
  }
};

/** What a button or a dialog calls a choice. Words of the orchestrator are
 * quoted, and those of an option that lands work are Vespiary's own.
 * @param {Pick<DecisionOption,'label'|'action'>} option - The choice
 * @param {boolean} quoted - Whether the orchestrator worded the landing request
 * @returns {string} The button label with the wording appropriate to the request.
 */
export const optionLabel = ({ label, action }, quoted) => {
  if (action?.type === 'land') {
    return 'Land tested commit';
  }
  return quoted ? `“${label}”` : label;
};
/** Whoever may not approve a landing may not close the request for the others
 * either, but can still ask about it.
 * @param {string|undefined} landingDenied - Why this person may not approve it
 * @param {string|undefined} type - Effect of the choice
 * @returns {boolean} Whether the daemon would take the choice */
export const mayChoose = (landingDenied, type) =>
  !landingDenied || type === 'request_clarification';

/** The note is all such a choice says, as the daemon requires too.
 * @param {Pick<DecisionOption,'label'|'action'>} option - The choice
 * @returns {boolean} Whether it cannot be sent without a note */
export const needsNote = ({ label, action }) =>
  action?.type === 'request_clarification' || label === NOTE_CHOICE;

/** Two short choices that need nothing else fit beside the title. Any other
 * request lists them, each with its consequence.
 * @param {DecisionOption[]} options - Every choice of the request
 * @param {boolean} quoted - Whether the orchestrator worded the landing request
 * @returns {boolean} Whether the choices are buttons */
export const isShort = (options, quoted) => {
  const labels = options.map(option => optionLabel(option, quoted));
  return (
    options.length <= 2 &&
    !options.some(needsNote) &&
    labels.every(label => label.length <= 24) &&
    labels.join('').length <= 40
  );
};
