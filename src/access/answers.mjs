import { PLATFORMS } from '#config/constants.mjs';
import * as constants from '#services/constants.mjs';
import {
  opensOwnerDialog,
  STEERED_ACTIONS,
} from '#services/decision-input.mjs';
import { decisionDetail } from '#services/decisions.mjs';

/** @import { Approval, ApprovalDecision } from '#services/types.d.ts' */
/** @import { SensitiveLine } from './sensitive.mjs' */

/**
 * How a yes arrived. `other` is in no list, so it approves nothing.
 *
 * @typedef {'passkey' | 'session' | 'token' | 'role-token' | 'cli' | 'chat' |
 * 'rule' | 'merge-queue' | 'mcp' | 'other'} Way
 */

/**
 * @typedef {object} AnswerRule
 * @property {'approve' | 'owner' | 'system' | 'manage' | 'confirm' |
 * 'authorize' | 'option'} who - Who may answer; `option` leaves it to what the
 * chosen option of a decision does
 * @property {readonly Way[]} ways - How a yes may arrive. A no may arrive any way
 * @property {SensitiveLine | null} line - The line of the sensitive actions for
 * which the dashboard asks for a passkey
 * @property {boolean} legacy - Whether an approval with no record of its way
 * counts, as one of an older version has none
 */

/**
 * @typedef {object} Answer
 * @property {ApprovalDecision['reviewChoice']} [reviewChoice] - What a yes to a
 * stuck review does
 * @property {string} [option] - The option of a decision
 */

/** @typedef {Pick<Approval, 'kind' | 'detail'> & { serverFiled?: boolean }} Asked */

/** @type {readonly Way[]} */
const ANY = ['passkey', 'session', 'token', 'role-token', 'cli', 'chat'];

/** @type {readonly Way[]} */
const PERSON = ['passkey', 'token', 'cli'];

/**
 * One row of the table.
 *
 * @param {AnswerRule['who']} who - Who may answer
 * @param {readonly Way[]} [ways] - How a yes may arrive
 * @param {SensitiveLine | null} [line] - Its line of the sensitive actions
 * @param {boolean} [legacy] - Whether an approval with no record counts
 * @returns {Readonly<AnswerRule>} The rule
 */
const rule = (who, ways = ANY, line = null, legacy = true) =>
  Object.freeze({ who, ways: Object.freeze([...ways]), line, legacy });

const APPROVE = rule('approve');
const OWNER = rule('owner');
const OWNER_PERSON = rule('owner', PERSON, 'approvals');
const SYSTEM = rule('system');
const CONFIRM = rule('confirm');
const MANAGE = rule('manage', [...ANY, 'rule']);
const ACCEPT_FINDINGS = rule('manage', ['passkey', 'token'], 'landing');

/** A kind without a row that Vespiary worded: an owner, in person. */
const UNLISTED_OWN = rule('owner', ['passkey', 'cli'], 'approvals', false);

const NOT_CHAT = ANY.filter(way => way !== 'chat');
const OPTION = rule('option', NOT_CHAT);
const DIALOG_OPTION = rule('option', ['passkey', 'session']);
const UNLISTED_OPTION = rule('owner', ['passkey', 'cli'], 'approvals', false);
const OPTION_RULES = new Map([
  ['land', rule('option', ['passkey', 'token'], 'landing')],
  ['add_checks', rule('option', ['passkey'], 'commands')],
]);

/**
 * The rule of the option of a decision, by what choosing it does.
 *
 * @param {Asked} approval - The decision
 * @param {Answer} answer - The chosen option
 * @returns {Readonly<AnswerRule>} The rule
 */
const optionRule = (approval, { option }) => {
  const { options } = decisionDetail(/** @type {Approval} */ (approval));
  const action = options?.find(item => item.label === option)?.action;

  if (!action || STEERED_ACTIONS.has(action.type)) {
    return OPTION;
  }

  if (opensOwnerDialog(action)) {
    return DIALOG_OPTION;
  }

  return OPTION_RULES.get(action.type) ?? UNLISTED_OPTION;
};

/**
 * @param {Asked} approval - A confirmation of a destructive call
 * @returns {Readonly<AnswerRule>} The rule; for owners when what it changes is
 */
const confirmationRule = ({ detail }) =>
  detail?.owner === true ? OWNER : CONFIRM;

/**
 * @typedef {Readonly<AnswerRule> |
 * ((approval: Asked, answer: Answer) => Readonly<AnswerRule>)} Row
 */

/**
 * Who may answer each kind of approval, and how a yes may arrive. A new kind
 * gets its row here; without one only an owner in person approves it.
 *
 * @type {[string, Row][]}
 */
const ROWS = [
  ['gate', APPROVE],
  // Not a token: a yes here can make an owner or a token that outlives it.
  [constants.GATE_OWNER_KIND, rule('owner', ['passkey', 'cli'], 'approvals')],
  ['request', APPROVE],
  [
    'mcp-server',
    // One call of a tool of a server that is allowed already.
    ({ detail }) => (detail?.tool === undefined ? OWNER_PERSON : OWNER),
  ],
  ['unsigned-skill', OWNER_PERSON],
  [constants.MCP_CONFIRM_KIND, confirmationRule],
  [constants.QUEUE_CLEAR_KIND, confirmationRule],
  [constants.ISSUE_WRITE_KIND, OWNER],
  [constants.RUNNER_JOB_KIND, APPROVE],
  [constants.SOURCE_WRITE_KIND, APPROVE],
  [constants.NODE_FILES_FETCH_KIND, SYSTEM],
  [constants.NODE_FILES_PUT_KIND, SYSTEM],
  [
    constants.SYSTEM_UPDATE_KIND,
    rule('system', ['passkey', 'token', 'role-token', 'cli'], 'updates'),
  ],
  [
    'approval',
    (_approval, { reviewChoice }) =>
      reviewChoice === 'land' ? ACCEPT_FINDINGS : MANAGE,
  ],
  ['review-cap', rule('manage')],
  ['land', rule('authorize', ['merge-queue'])],
  [constants.DECISION_KIND, optionRule],
];

const RULES = new Map(ROWS);

/**
 * Who may answer an approval, and how a yes may arrive. A kind without a row
 * that a caller worded is like any other request.
 *
 * @param {Asked} approval - The approval
 * @param {Answer} [answer] - What is chosen
 * @returns {Readonly<AnswerRule>} The rule
 */
export const answerRule = (approval, answer = {}) => {
  const entry = RULES.get(approval.kind);

  if (!entry) {
    return approval.serverFiled ? UNLISTED_OWN : APPROVE;
  }

  return typeof entry === 'function' ? entry(approval, answer) : entry;
};

/** The ways that name themselves. */
const NAMED_WAYS = new Map(
  /** @type {const} */ ([
    ['socket', 'cli'],
    ['standing-rule', 'rule'],
    ['merge-queue', 'merge-queue'],
    ['mcp', 'mcp'],
  ])
);

/**
 * How an answer arrived.
 *
 * @param {Pick<ApprovalDecision, 'via' | 'freshPasskey' | 'passkeyConfirmed' |
 * 'personId'>} decision - Who decides, with the person behind a token
 * @returns {Way} The way
 */
export const howOf = ({ via, freshPasskey, passkeyConfirmed, personId }) => {
  if (via === 'web') {
    return freshPasskey || passkeyConfirmed ? 'passkey' : 'session';
  }

  if (via === 'token') {
    return personId ? 'token' : 'role-token';
  }

  // A chat answers as `<platform>:<channel>`.
  const [platform] = via.split(':');

  if (/** @type {readonly string[]} */ (PLATFORMS).includes(platform ?? '')) {
    return 'chat';
  }

  return NAMED_WAYS.get(/** @type {'socket'} */ (via)) ?? 'other';
};

/**
 * @param {Readonly<AnswerRule>} answers - The rule of an approval
 * @param {string} way - How a yes arrived
 * @returns {boolean} Whether it counts
 */
export const allows = (answers, way) =>
  /** @type {readonly string[]} */ (answers.ways).includes(way);
