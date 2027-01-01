import { DEFAULT_CONFIRM_MINUTES } from '#config/constants.mjs';
import { MINUTE_MS } from '#core/constants.mjs';
import { forbidden, VespiaryError } from '#core/errors.mjs';
import { collapseWhitespace, truncate } from '#core/text.mjs';
import { lacksChange } from '#services/approval-input.mjs';
import {
  GATE_OWNER_KIND,
  PERMISSIONS,
  PERSON_ROLES,
  TRUSTED_ROLES,
} from '#services/constants.mjs';
import { effectivePermissions } from '#services/permissions.mjs';

import { answerRule } from './answers.mjs';
import { approvesForServer, grantsOf } from './groups.mjs';
import { matchesRoles } from './index.mjs';

/** @import { Principal } from './groups.mjs' */
/** @import { Auth } from '#api/types.d.ts' */
/** @import { Clock } from '#core/types.d.ts' */
/** @import { Approval, ApprovalDecision, Membership, Services } from '#services/types.d.ts' */

/**
 * @typedef {object} SensitiveAction
 * @property {SensitiveLine} line - The line of the list it is on
 * @property {string} sentence - What would happen, for the prompt
 * @property {boolean} [sessionOnly] - Refused to the CLI on the server too
 * @property {boolean} [person] - A person's token may take it too
 * @property {string} [page] - Its address on the dashboard, if not its line's
 * @property {string} [where] - What the menu calls that page
 * @property {boolean} [weakensGuard] - Whether it turns the confirmation gate
 * off, which the token guard would refuse every token
 */
/** @typedef {{ page?: string, where?: string, token: boolean, within?: number }} Line */

const NAME_MAX = 80;

/** How much of an agent's command a sentence shows. */
const COMMAND_MAX = 300;

/**
 * Every kind of action that needs a fresh passkey. A route names its line
 * (`sensitive` in its spec), and `authz.test.mjs` fails for a route for owners
 * that names none and has no reason not to.
 *
 * `page` and `where` are where a person does it on the dashboard, for the
 * lines that send somebody there. `token` is whether a full-power token may:
 * it was confirmed when it was made. Not for what gives somebody rights or a
 * way in, speaks in a person's name or needs that person's own decision.
 *
 * Taking something away is on no line: it must be quick.
 */
export const SENSITIVE = Object.freeze({
  /** Who may do what: owners, groups, roles and permissions. */
  access: { page: '/#/people', where: 'People', token: false },
  /** Ways in, and what speaks in one's name. */
  waysIn: { page: '/#/people', where: 'People', token: false },
  devices: {
    page: '/#/profile/notifications',
    where: 'Notifications',
    token: false,
  },
  /** API tokens and MCP clients. */
  tokens: { page: '/#/system', where: 'System', token: false },
  /**
   * Accepting a review's open findings, and landing: approving it, granting it
   * for some hours and settling one (`assertLandingConfirmed`). A person's own
   * token may approve one.
   */
  landing: { page: '/#/approvals', where: 'Approvals', token: false },
  /**
   * How long a passkey confirmation counts. Changing it takes one this new,
   * however long the window is, so a long window cannot keep itself open.
   */
  confirmation: {
    page: '/#/settings/dashboard',
    where: 'Settings',
    token: false,
    within: 10 * MINUTE_MS,
  },
  /** Approvals only owners may give, many at once, and standing ones. */
  approvals: { page: '/#/approvals', where: 'Approvals', token: false },
  /** Commands on the server, protections, MCP servers, skills, machines. */
  commands: { token: true },
  /** How many jobs a node runs and what they may take of its machine. */
  limits: { page: '/#/nodes', where: 'Nodes', token: false },
  /** Updates of Vespiary, its tools and system packages. */
  updates: { token: true },
  /** Backups, which hold everything. */
  backups: { token: true },
  /** Another backup key, and putting a backup in place of the database. */
  restores: { page: '/#/system', where: 'System', token: false },
});

/** @typedef {keyof typeof SENSITIVE} SensitiveLine */

/**
 * A name from a request or an agent as a sentence may show it: on one line,
 * without characters that hide or reorder text, and cut.
 *
 * @param {unknown} value - The name
 * @param {number} [max] - Its longest
 * @returns {string} The name to show
 */
export const shown = (value, max = NAME_MAX) =>
  truncate(
    collapseWhitespace(String(value ?? '').replaceAll(/\p{C}/gu, ' ')),
    max
  );

/**
 * A free text in quotes, so nobody takes it for Vespiary's own words.
 *
 * @param {unknown} value - The text
 * @returns {string} The quoted text
 */
export const quoted = value => `“${shown(value).replaceAll(/[“”]/g, '"')}”`;

/**
 * A count with its noun.
 *
 * @param {number} count - How many
 * @param {string} noun - Its singular
 * @returns {string} e.g. `3 jobs`
 */
export const counted = (count, noun) =>
  `${count} ${count === 1 ? noun : `${noun}s`}`;

/**
 * Words as one list: `a, b and c`.
 *
 * @param {readonly string[]} words - The words
 * @returns {string} The list
 */
export const listed = words =>
  words.length > 1
    ? `${words.slice(0, -1).join(', ')} and ${words.at(-1)}`
    : (words[0] ?? 'nothing');

/**
 * The most powerful of some roles, as a sentence names it.
 *
 * @param {readonly string[]} roles - The roles
 * @returns {string} e.g. `an owner`
 */
export const roleWords = roles => {
  const role = PERSON_ROLES.find(item => roles.includes(item)) ?? 'observer';

  return `${/^[aeiou]/.test(role) ? 'an' : 'a'} ${role}`;
};

/**
 * Whether a list allows more than another; null allows everything.
 *
 * @param {readonly string[] | null} after - The new list
 * @param {readonly string[] | null} before - The old one
 * @returns {boolean} True when it does
 */
const allowsMore = (after, before) =>
  before !== null &&
  (after === null || after.some(item => !before.includes(item)));

/**
 * How far down the list of roles somebody is. A role made up for older
 * versions says too little of somebody whose groups let them approve.
 *
 * @param {Principal} person - The person
 * @returns {number} 0 for an owner
 */
const rankOf = person => {
  const index = PERSON_ROLES.findIndex(role => matchesRoles(person, [role]));

  return index === -1 ? PERSON_ROLES.length : index;
};

/**
 * Where some memberships are for. By name where one is known: older lists of
 * actions name projects, groups hold their ids, and one project in both is no
 * new one.
 *
 * @param {readonly Membership[]} grants - The memberships
 * @returns {string[] | null} The projects, null for all
 */
const placesOf = grants =>
  grants.some(({ projects }) => projects === null)
    ? null
    : grants.flatMap(
        ({ projects, projectNames }) => projectNames ?? projects ?? []
      );

/**
 * What a membership can give: reading on the dashboard, being shown a project
 * in chat (as `isShown`), every permission, and approving what belongs to no
 * project.
 *
 * @type {((grant: Membership) => boolean)[]}
 */
const GIVES = [
  () => true,
  ({ group, permissions }) => group !== null || permissions.includes('ask'),
  approvesForServer,
  ...PERMISSIONS.map(
    action =>
      /**
       * @param {Membership} grant - The membership
       * @returns {boolean} Whether the permissions hold one of them.
       */
      ({ permissions }) =>
        permissions.includes(action)
  ),
];

/**
 * Whether somebody may write to Vespiary in more chats than before. It counts
 * only when something is left to see or do there.
 *
 * @param {Principal} before - The person as they are
 * @param {Principal} after - The person once changed
 * @returns {boolean} True when they may
 */
const opensChats = (before, after) => {
  const old = effectivePermissions(before);
  const next = effectivePermissions(after);

  return (
    grantsOf(after).some(
      ({ group, permissions }) => group !== null || permissions.length > 0
    ) &&
    (allowsMore(next.chats, old.chats) ||
      allowsMore(next.channels, old.channels))
  );
};

/**
 * Whether a change gives a person anything they did not have. Each right is
 * compared with the projects it holds in: added up, a wider group could hide
 * behind another one. Nothing taken away counts.
 *
 * @param {Principal} before - The person as they are
 * @param {Principal} after - The person once changed
 * @returns {boolean} True when they gain something
 */
export const gainsRights = (before, after) => {
  const held = grantsOf(before);
  const given = grantsOf(after);
  // Beside a list of actions from before groups, a role counts on its own.
  const byRole =
    after.roles.includes('owner') || given.some(({ group }) => group === null);

  return (
    (byRole && rankOf(after) < rankOf(before)) ||
    // Sending files: `approve` in such a list does not give it.
    (matchesRoles(after, TRUSTED_ROLES) &&
      !matchesRoles(before, TRUSTED_ROLES)) ||
    allowsMore(after.roles, PERSON_ROLES) ||
    // Somebody in no group may not even read what belongs to no project.
    (held.length === 0 && given.length > 0) ||
    GIVES.some(gives =>
      allowsMore(placesOf(given.filter(gives)), placesOf(held.filter(gives)))
    ) ||
    opensChats(before, after)
  );
};

/**
 * An agent's command as a sentence shows it: as it is stored
 * (`displayCommand`), since the shell reads other quotes or blanks otherwise.
 * A curly quote could end the ones around it, so it becomes �. What does not
 * fit is counted, so nobody approves it believing they saw all of it.
 *
 * @param {unknown} command - The command
 * @returns {string} The command in quotes, cut when that makes it shorter
 */
export const commandWords = command => {
  const text = String(command ?? '').replaceAll(/[“”]/g, '\ufffd');
  const whole = `“${text}”`;
  // The last character of a cut text is its ellipsis.
  const cut = `“${truncate(text, COMMAND_MAX)}” (and ${text.length - COMMAND_MAX + 1} more characters: read the details first)`;

  return whole.length <= cut.length ? whole : cut;
};

/**
 * What approving a request does, where only owners may.
 *
 * @param {Pick<Approval, 'kind' | 'ref' | 'detail'>} approval - The request
 * @returns {string} The sentence
 */
const approvalSentence = ({ kind, ref, detail }) => {
  if (kind === 'mcp-server') {
    const server = /** @type {{ name?: string } | undefined} */ (detail.server);

    return `Allow the MCP server ${quoted(server?.name)}`;
  }

  if (kind === 'unsigned-skill') {
    return `Allow the unsigned skill ${quoted(detail.name)} from ${quoted(detail.hub)}`;
  }

  if (kind !== GATE_OWNER_KIND) {
    return `Approve the request ${ref}`;
  }

  const change = detail.change ? ' (read the change in the details first)' : '';

  return `Let an agent go ahead with ${commandWords(detail.command)}${change}`;
};

/**
 * @param {Pick<Approval, 'kind' | 'ref' | 'detail'>} approval - The request
 * @param {SensitiveLine} line - Its line
 * @returns {string} What approving it does
 */
const lineSentence = (approval, line) => {
  if (line === 'updates') {
    return `Approve the system upgrade ${approval.ref}`;
  }

  return line === 'landing'
    ? `Accept the open findings of a review (${approval.ref})`
    : approvalSentence(approval);
};

/**
 * What approving a request does that is on the list, or null for one that is
 * not: denying never is, nor is what `answerRule` gives no line. Neither is
 * what only owners may give, for anybody else, nor an edit that does not show
 * its change: no passkey helps them, and the decision itself says so
 * (`approvals.decide`).
 *
 * @param {Pick<Approval, 'kind' | 'ref' | 'detail'> &
 * { serverFiled?: boolean }} approval - The request
 * @param {Pick<ApprovalDecision, 'approve' | 'reviewChoice'> & { owner?: boolean }}
 * decision - The answer, and whether an owner gives it
 * @returns {SensitiveAction | null} The action
 */
export const approvalAction = (approval, decision) => {
  const { approve, reviewChoice, owner = true } = decision;
  const { line, ways } = answerRule(approval, { reviewChoice });

  if (!approve || lacksChange(approval) || !line) {
    return null;
  }

  if (!owner && line !== 'updates') {
    return null;
  }

  return {
    line,
    person: ways.includes('token'),
    // The address chat already links to: notices drop what follows a `#`.
    page: `/approvals/${encodeURIComponent(approval.ref)}`,
    where: 'Approvals',
    sentence: lineSentence(approval, line),
  };
};

/**
 * Whether a route's action has to be worked out for a caller. The CLI on the
 * server may all but land, and a full-power token what its lines say, so
 * neither is slowed down or told of another error first.
 *
 * @param {Auth} auth - The caller
 * @param {readonly SensitiveLine[]} lines - The lines the route names
 * @returns {boolean} False when nothing it asks for can be refused here
 */
export const isAsked = (auth, lines) => {
  if (auth.via === 'web' || lines.includes('landing')) {
    return true;
  }

  return (
    auth.via === 'token' &&
    !(auth.role === 'admin' && lines.every(line => SENSITIVE[line].token))
  );
};

/**
 * Until when a session's confirmation counts: as long as the window was when
 * it was given, and never longer than the window is now. Using the dashboard
 * does not prolong it.
 *
 * @param {{ createdAt: number, confirmedUntil?: number | null }} session - When
 * it was confirmed, and until when that was to count
 * @param {number} minutes - The window now
 * @returns {number} The last time it counts at
 */
export const confirmationEnd = ({ createdAt, confirmedUntil }, minutes) =>
  Math.min(
    // A session from before this was kept had the window of its time.
    confirmedUntil ?? createdAt + DEFAULT_CONFIRM_MINUTES * MINUTE_MS,
    createdAt + minutes * MINUTE_MS
  );

/**
 * Whether a browser session holds a fresh passkey confirmation of its person.
 * One covers everything, also what was asked for after it.
 *
 * @param {Auth} auth - The caller
 * @param {number} now - The time
 * @param {number} [within] - How new it must be, when the window is too long
 * @returns {boolean} True when it does
 */
export const isConfirmed = (auth, now, within = Infinity) => {
  const { authenticatedAt, confirmedUntil = -Infinity } = auth;

  return Boolean(
    auth.via === 'web' &&
    auth.credentialId &&
    auth.personId &&
    authenticatedAt !== undefined &&
    authenticatedAt <= now &&
    now <= confirmedUntil &&
    now - authenticatedAt <= within
  );
};

/**
 * Where on the dashboard a person takes an action, as a link when this
 * instance knows its address.
 *
 * @param {Pick<Services, 'settings'>} services - The settings
 * @param {Pick<SensitiveAction, 'line' | 'page' | 'where'>} action - The action
 * @returns {Promise<string>} e.g. `on the dashboard, under People: https://…`
 */
export const dashboardPlace = async ({ settings }, action) => {
  /** @type {Pick<Line, 'page' | 'where'>} */
  const { page, where } = { ...SENSITIVE[action.line], ...action };
  const place = `on the dashboard${where ? `, under ${where}` : ''}`;
  const { publicUrl } = await settings.get('instance');
  const { origins } = await settings.get('dashboard');
  const base = (publicUrl ?? origins[0])?.replace(/\/+$/, '');

  return base && page ? `${place}: ${base}${page}` : place;
};

/**
 * Refuses an action where no passkey can be asked: chat, MCP and API tokens.
 *
 * @param {Pick<Services, 'settings'>} services - The settings
 * @param {SensitiveAction} action - The action
 * @returns {Promise<never>} Never: it always throws
 * @throws {VespiaryError} `E_FORBIDDEN`, with where to do it
 */
export const refuseElsewhere = async (services, action) => {
  const place = await dashboardPlace(services, action);

  throw forbidden(
    `${action.sentence}: this needs your passkey. Do it ${place}`
  );
};

/**
 * Throws unless the caller may take a sensitive action now. The CLI on the
 * server always may, since whoever opens its socket has the server. A session
 * needs a passkey confirmation that still counts. A token may only what
 * its line says, with full power, or what a person's token may (`person`),
 * which the decision itself then checks.
 *
 * Call it before anything has happened: the dashboard shows the sentence,
 * asks for the passkey and sends the same request again.
 *
 * @param {{ services: Pick<Services, 'settings'> &
 * Partial<Pick<Services, 'tokenGuard'>>, clock: Clock }} ctx - The settings,
 * the token guard, which hears of what a token goes on to do, and the clock
 * @param {Auth} auth - The caller
 * @param {SensitiveAction | null} action - The action, or null for one that
 * is not sensitive
 * @param {number} [now] - The time to check at, for one answer to many
 * requests: that it was sent in time counts for all of them
 * @returns {Promise<void>}
 * @throws {VespiaryError} `E_CONFIRM` for a session to confirm, else
 * `E_FORBIDDEN`
 */
export const assertConfirmed = async (
  { services, clock },
  auth,
  action,
  now = clock.now()
) => {
  if (!action || (auth.via === 'socket' && !action.sessionOnly)) {
    return;
  }

  if (auth.via === 'web') {
    const line = /** @type {Line} */ (SENSITIVE[action.line]);

    if (!isConfirmed(auth, now, line.within)) {
      throw new VespiaryError('E_CONFIRM', action.sentence, {
        details: { line: action.line, minutes: auth.confirmationMinutes },
      });
    }

    return;
  }

  if (auth.via === 'token' && !action.sessionOnly) {
    const full = auth.role === 'admin' && SENSITIVE[action.line].token;

    if (full || (action.person && auth.personRoles !== undefined)) {
      await services.tokenGuard?.sensitive(auth, action);
      return;
    }
  }

  await refuseElsewhere(services, action);
};
