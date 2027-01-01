import { grantsOf, isBeyondRoles } from '#access/groups.mjs';
import {
  counted,
  gainsRights,
  listed,
  quoted,
  roleWords,
  shown,
} from '#access/sensitive.mjs';
import { leaveOutAloneWords } from '#services/check-step-leave.mjs';
import { sameButAlone } from '#services/check-steps.mjs';
import { PERSON_ACTIONS } from '#services/constants.mjs';
import { effectivePermissions } from '#services/permissions.mjs';
import {
  protectedProjectFields,
  protectedSettings,
} from '#services/settings-owners.mjs';
import { humanize } from '#web/lib/settings-labels.mjs';

import { ACTION_TEXT } from './auth/rights.mjs';

/** @import { Principal } from '#access/groups.mjs' */
/** @import { SensitiveAction } from '#access/sensitive.mjs' */
/**
 * @import {
 *   Group,
 *   Membership,
 *   Person,
 *   PersonPermissions,
 *   Project,
 *   SettingsChange,
 * } from '#services/types.d.ts'
 */

/** How many names a sentence shows before it counts the rest. */
const NAMED = 3;

/**
 * The first of some names, and how many more there are.
 *
 * @param {string[]} names - The names
 * @returns {string} e.g. `Bob, Carol, Dan and 4 more`
 */
const firstOf = names => {
  const more = names.length - NAMED;

  return listed(more > 1 ? [...names.slice(0, NAMED), `${more} more`] : names);
};

/**
 * Some fields, as the dashboard labels them.
 *
 * @param {string[][]} paths - Their paths
 * @returns {string} e.g. `Gate: Enabled and Extra Ask`
 */
const fieldWords = paths =>
  firstOf(paths.map(path => path.map(key => shown(humanize(key))).join(': ')));

/**
 * A chat channel that would talk to another server, or an option of it that
 * nobody has looked at.
 *
 * @param {{ id: string, options?: Record<string, unknown> }} channel - The
 * channel as it would be
 * @param {string[]} names - The options for owners that change
 * @returns {string} The sentence
 */
export const channelSentence = ({ id, options = {} }, names) =>
  names.includes('apiRoot') && options.apiRoot
    ? `Connect the chat channel ${quoted(id)} to ${shown(options.apiRoot)}`
    : `Change ${fieldWords(names.map(name => [name]))} of the chat channel ${quoted(id)}`;

/**
 * Whether a path is how long a passkey confirmation counts.
 *
 * @param {string[]} path - The path
 * @returns {boolean} True for `dashboard.confirmationMinutes`
 */
const isWindow = path => path.join('.') === 'dashboard.confirmationMinutes';

/**
 * @param {SettingsChange} change - A section as it is and as it would be
 * @returns {boolean} Whether it sets another confirmation window
 */
const changesWindow = ({ section, before, after }) =>
  protectedSettings(section, before, after).some(isWindow);

/**
 * @param {SettingsChange} change - A section that sets another window
 * @returns {{ before: number, after: number }} The window, in minutes
 */
const windowOf = ({ before, after }) => ({
  before: /** @type {any} */ (before)?.confirmationMinutes,
  after: /** @type {any} */ (after)?.confirmationMinutes,
});

/**
 * @param {SettingsChange} change - A section as it is and as it would be
 * @returns {string[]} What a new confirmation window means, if it sets one
 */
const windowSentence = change => {
  if (!changesWindow(change)) {
    return [];
  }

  const { before, after } = windowOf(change);

  return [
    `Let a passkey confirmation count for ${counted(after, 'minute')} instead of ${before}`,
  ];
};

/**
 * What the audit log keeps of a new confirmation window: a replaced section
 * may set it without naming it.
 *
 * @param {SettingsChange[]} changes - The sections a write changes
 * @returns {{ confirmationWindow?: { before: number, after: number } }} The
 * window as it was and as it is, when it changes
 */
export const windowChange = changes => {
  const change = changes.find(changesWindow);

  return change ? { confirmationWindow: windowOf(change) } : {};
};

/**
 * What a change of one section does that is for owners.
 *
 * @param {SettingsChange} change - The section as it is and as it would be
 * @returns {string[]} The sentences
 */
const sectionSentences = change => {
  const { section, before, after } = change;
  const paths = protectedSettings(section, before, after).filter(
    path => !isWindow(path)
  );
  const [commands, ofChannels, others] = [
    paths.filter(isCommand),
    paths.filter(isChannelOption),
    paths.filter(path => !isCommand(path) && !isChannelOption(path)),
  ];
  const channels = /** @type {{ id: string }[]} */ (
    /** @type {any} */ (after)?.channels ?? []
  );

  return [
    ...windowSentence(change),
    ...commands.map(
      ([, provider = '']) =>
        `Change the command that starts ${humanize(provider)}`
    ),
    ...(others.length
      ? [
          `Change ${fieldWords(others.map(path => path.slice(1)))} in ${humanize(section)}`,
        ]
      : []),
    ...channels.flatMap(channel => {
      const names = ofChannels
        .filter(path => path[2] === channel.id)
        .map(path => path[3] ?? '');

      return names.length ? [channelSentence(channel, names)] : [];
    }),
  ];
};

/**
 * Whether a path is the command that starts an agent.
 *
 * @param {string[]} path - The path
 * @returns {boolean} True for `providers.*.command`
 */
const isCommand = path =>
  path.length === 3 && path[0] === 'providers' && path[2] === 'command';

/**
 * Whether a path is an option of a chat channel.
 *
 * @param {string[]} path - The path
 * @returns {boolean} True for `messaging.channels.<id>.<option>`
 */
const isChannelOption = path =>
  path[0] === 'messaging' && path[1] === 'channels';

/**
 * @param {SettingsChange} change - A section as it is and as it would be
 * @returns {boolean} Whether it turns the confirmation gate off
 */
const turnsGateOff = ({ section, before, after }) =>
  section === 'security' &&
  /** @type {any} */ (before)?.gate?.enabled === true &&
  /** @type {any} */ (after)?.gate?.enabled === false;

/**
 * What a change of settings does that is on the list of sensitive actions.
 *
 * @param {SettingsChange[]} changes - The sections it writes
 * @returns {SensitiveAction | null} The action, or null when it touches
 * nothing for owners
 */
export const settingsAction = changes => {
  const [first, ...rest] = changes.flatMap(sectionSentences);

  return first === undefined
    ? null
    : {
        // No token may set the window, unlike the rest.
        line: changes.some(changesWindow) ? 'confirmation' : 'commands',
        sentence: listed([
          first,
          ...rest.map(text => text.replace(/^./, start => start.toLowerCase())),
        ]),
        ...(changes.some(turnsGateOff) && { weakensGuard: true }),
      };
};

/**
 * The checks a change newly lets be left out of work that lands without a
 * person, and the fields still to name beside them.
 *
 * @param {Project | null} before - The project, or null for a new one
 * @param {Record<string, unknown>} after - The fields it would have
 * @param {string[][]} fields - The protected fields that change
 * @returns {{ alone?: string, named: string[][] }} Its words, and the fields
 */
const leftOutAlone = (before, after, fields) => {
  const next = /** @type {any} */ (after.providerOverrides);
  const alone = leaveOutAloneWords(
    String(before?.name ?? after.name),
    before?.providerOverrides,
    next
  );
  // Where nothing else of the list changes, its sentence says it all.
  const same =
    alone &&
    sameButAlone(before?.providerOverrides.checkSteps, next?.checkSteps);

  return {
    alone,
    named: same ? fields.filter(([name]) => name !== 'checkSteps') : fields,
  };
};

/**
 * What adding or changing a project does that is on the list of sensitive
 * actions: its folder on the server, its default branch once it exists, and
 * the rules its work lands by.
 *
 * @param {Project | null} before - The project, or null for a new one
 * @param {Record<string, unknown>} after - The fields it would have
 * @returns {SensitiveAction | null} The action, or null when it touches
 * nothing for owners
 */
export const projectAction = (before, after) => {
  const paths = protectedProjectFields(/** @type {any} */ (before), after);
  const fields = paths
    .filter(([name]) => name !== 'source')
    .map(path => (path[0] === 'providerOverrides' ? path.slice(1, 3) : path));
  const project = shown(before?.name ?? after.name);
  const { alone, named } = leftOutAlone(before, after, fields);
  const words = fieldWords(distinct(named));
  const sentences = [
    ...(alone ? [alone] : []),
    ...(fields.length < paths.length
      ? [`let jobs run in the folder ${shown(after.source)}`]
      : []),
    ...(named.length
      ? [
          before
            ? `change ${words} in the project ${project}`
            : `add the project ${project} with its own ${words}`,
        ]
      : []),
  ];
  const sentence = listed(sentences).replace(/^./, start =>
    start.toUpperCase()
  );

  if (!sentences.length) {
    return null;
  }

  // As loosening the rule of landings: with a passkey, never by the CLI or a
  // token, which an agent on this server may hold.
  return alone
    ? {
        line: 'landing',
        sessionOnly: true,
        page: '/#/projects',
        where: 'Projects',
        sentence,
      }
    : { line: 'commands', sentence };
};

/**
 * Paths without repeats, for fields cut to where a person changes them.
 *
 * @param {string[][]} paths - The paths
 * @returns {string[][]} Each once
 */
const distinct = paths => [
  ...new Map(paths.map(path => [path.join('.'), path])).values(),
];

/**
 * What a membership lets somebody do and where, with the group it comes from.
 *
 * @param {Membership} membership - The membership
 * @returns {string} e.g. `decide approvals in web (group “Reviewers”)`
 */
const mayWords = ({ group, name, permissions, projects, projectNames }) => {
  const names = projectNames ?? projects;
  const some = names?.length ? listed(names.map(item => shown(item))) : null;
  const where = some ?? (names ? 'no project' : 'every project');
  const what = permissions.length
    ? `${listed(permissions.map(action => ACTION_TEXT[action]))} in ${where}`
    : `look at ${where}`;

  return group === null ? what : `${what} (group ${quoted(name)})`;
};

/**
 * What somebody may do because of their groups.
 *
 * @param {readonly Membership[]} groups - The memberships
 * @returns {string} Every one in words
 */
const groupWords = groups =>
  groups.length ? listed(groups.map(mayWords)) : 'do nothing';

/**
 * What a person is, with their own list of actions when they have one: that
 * counts then, not what the role allows.
 *
 * @param {Principal} person - Their roles and what they may do
 * @returns {string} e.g. `an observer who may decide approvals in web`
 */
const personWords = person => {
  const role = roleWords(person.roles);

  return effectivePermissions(person).custom
    ? `${role} who may ${groupWords(grantsOf(person))}`
    : role;
};

/** Where somebody may write to Vespiary, by kind of chat. */
const CHAT_TEXT = { dm: 'in private chats', group: 'in group chats' };

/**
 * The chats a change opens to somebody, which their groups do not show.
 *
 * @param {PersonPermissions} old - What they may do
 * @param {PersonPermissions} next - What they would
 * @returns {string} e.g. `in private chats`, or nothing
 */
const newChats = (old, next) => {
  const kinds = next.chats.filter(kind => !old.chats.includes(kind));
  const channels = next.channels?.filter(id => !old.channels?.includes(id));
  const words = kinds.map(kind => CHAT_TEXT[kind]);

  if (old.channels && !channels) {
    words.push('in every chat channel');
  } else if (old.channels && channels?.length) {
    words.push(
      `in the chat channel${channels.length > 1 ? 's' : ''} ${listed(channels.map(id => quoted(id)))}`
    );
  }

  return words.length ? listed(words) : '';
};

/**
 * The groups a change puts somebody in, or in more projects, with only those
 * projects.
 *
 * @param {readonly Membership[]} before - Those they are in
 * @param {readonly Membership[]} after - Those they would be in
 * @returns {Membership[]} The new ones
 */
const newMemberships = (before, after) =>
  after.flatMap(membership => {
    const old = before.find(({ group }) => group === membership.group);
    const { projects, projectNames } = membership;

    if (!old || (projects === null && old.projects !== null)) {
      return [membership];
    }

    const added = (projects ?? []).flatMap((id, index) =>
      old.projects?.includes(id) === false ? [projectNames?.[index] ?? id] : []
    );

    return added.length
      ? [{ ...membership, projects: added, projectNames: added }]
      : [];
  });

/**
 * What a person may do once changed, for the prompt.
 *
 * @param {Person} before - The person
 * @param {Person} after - The person once changed
 * @param {boolean} byGroups - Whether the change says so with groups
 * @returns {string[]} e.g. `make Bob an owner`
 */
const rightsWords = (before, after, byGroups) => {
  const { name } = before;
  const next = effectivePermissions(after);
  const chats = newChats(effectivePermissions(before), next);

  if (after.roles.includes('owner')) {
    return [`make ${name} an owner`];
  }

  // Roles would say too little of somebody in groups.
  if (byGroups || isBeyondRoles(after.groups)) {
    const added = newMemberships(before.groups, after.groups);

    return [
      ...(added.length ? [`let ${name} ${groupWords(added)}`] : []),
      ...(chats ? [`listen to ${name} ${chats}`] : []),
    ];
  }

  const also = chats && `, also ${chats}`;

  if (roleWords(after.roles) !== roleWords(before.roles)) {
    return [`make ${name} ${personWords(after)}${also}`];
  }

  const may = mayWords({
    group: null,
    name: null,
    permissions: next.actions,
    projects: next.projects,
  });

  return [`let ${name} ${may}${also}`];
};

/**
 * The fields of a person this list knows: those compared below, those that
 * give nobody anything, and `identities`, which only the server adds to
 * (`assertNoTypedChats`). Any other needs the passkey until somebody decides
 * about it.
 */
const PERSON_FIELDS = new Set([
  'roles',
  'groups',
  'permissions',
  'identities',
  'name',
  'aliases',
  'description',
  'preferDm',
]);

/**
 * What a change of a person gives them: rights, or nothing, for a rename or
 * for taking something away.
 *
 * @param {Person} before - The person
 * @param {Person} after - The person once changed
 * @param {Record<string, unknown>} changes - The fields the change sets
 * @returns {SensitiveAction | null} The action
 */
export const personAction = (before, after, changes) => {
  const undecided = Object.keys(changes).some(key => !PERSON_FIELDS.has(key));
  const gains = gainsRights(before, after);
  const rights = gains
    ? rightsWords(before, after, changes.groups !== undefined)
    : [];

  // A gain nobody found words for still asks.
  if (undecided || (gains && !rights.length)) {
    rights.push(`change what ${before.name} may do`);
  }

  if (!rights.length) {
    return null;
  }

  return {
    line: 'access',
    sentence: listed(rights).replace(/^./, start => start.toUpperCase()),
  };
};

/**
 * What adding a person gives them.
 *
 * @param {Person} person - The person as they would be
 * @param {Record<string, unknown>} fields - The fields they are added with
 * @returns {SensitiveAction} The action
 */
export const addAction = (person, fields) => {
  const owner = person.roles.includes('owner');
  const what =
    fields.groups !== undefined && !owner
      ? `, who may ${groupWords(person.groups)}`
      : ` as ${personWords(person)}`;

  return {
    line: 'access',
    sentence: `Add ${person.name}${what}`,
  };
};

/**
 * What making a group, or changing one, lets whoever is in it do. A new name
 * or a permission less gives nobody anything.
 *
 * @param {Pick<Group, 'name' | 'permissions'> | null} before - The group, or
 * null for a new one
 * @param {Pick<Group, 'name' | 'permissions'>} after - The group once saved
 * @param {readonly Person[]} [members] - Who is in it
 * @returns {SensitiveAction | null} The action, or null when it gives nothing
 */
export const groupAction = (before, after, members = []) => {
  const added = PERSON_ACTIONS.filter(
    action =>
      after.permissions.includes(action) &&
      !before?.permissions.includes(action)
  );
  const may = added.length
    ? listed(added.map(action => ACTION_TEXT[action]))
    : 'only look';

  if (!before) {
    return {
      line: 'access',
      sentence: `Make the group ${quoted(after.name)}, whose members may ${may}`,
    };
  }

  if (!added.length) {
    return null;
  }

  const group = `group ${quoted(before.name)}`;

  return {
    line: 'access',
    sentence: members.length
      ? `Let ${firstOf(members.map(({ name }) => name))} ${may} (${group})`
      : `Let the ${group} ${may}`,
  };
};
