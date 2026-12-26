import { actorJob, actorOf, actorText, quoted } from '../../lib/actors.mjs';
import { scrubText } from '../../lib/log-text.mjs';
import { href, jobPath } from '../../lib/router.mjs';
import {
  actorId,
  isRequestSender,
  dataId,
  targetId,
  useNames,
} from '../security/names.mjs';

/** @import { Names as ImportedNames } from '../security/names.mjs' */
/** @import { LogEntry } from './rows.mjs' */

/** @typedef {ImportedNames} Names */
/** @import {Part} from '../../components/log-table.mjs' */
/**
 * @typedef {object} Message
 * @property {Part[]} parts - What it was about
 * @property {Part[]} [by] - Who did it, kept apart from names others chose
 * @property {string} [href] - Its page
 * @property {string} [label] - Its heading
 */

/**
 * @param {LogEntry['subject']} subject - Event subject
 * @returns {string|null} Known reference of the declared kind
 */
export const subjectId = subject => {
  if (typeof subject?.kind !== 'string') {
    return null;
  }
  if (subject.kind === 'git-account') {
    return dataId('gitAccountId', subject.id);
  }
  if (subject.kind === 'git-profile') {
    return dataId('profileId', subject.id);
  }
  if (subject.kind === 'git-mapping') {
    return dataId('projectId', subject.id);
  }
  return dataId(`${subject.kind}Id`, subject.id);
};

/**
 * @param {Names} names - Scoped lookup results
 * @param {string|null} id - Typed reference
 * @returns {string|undefined} Display value safe for messages and tooltips
 */
export const label = (names, id) => {
  const value = id && names.get(id);
  return typeof value === 'string' && value ? scrubText(value) : undefined;
};

/**
 * Keep project references separate from free text and the row's own link.
 * @param {Names} names - Scoped lookup results
 * @param {string|null} id - Typed reference
 * @returns {Part|undefined} Project fragment
 */
export const projectPart = (names, id) => {
  const project = id && names.projects?.get(id);
  return project ? { project, text: project.name } : label(names, id);
};

/**
 * @param {LogEntry} entry - A log record
 * @returns {(string|null)[]} Typed references
 */
export const references = ({ actor, subject, type, data, source }) => [
  ...(isRequestSender(type, actor?.via)
    ? []
    : [
        actorId(actor?.name ?? '', type, actor?.personId),
        actorJob(actor?.name),
      ]),
  actorId(data?.by),
  typeof data?.by === 'string' ? actorJob(data.by) : null,
  source === 'audit'
    ? targetId({ action: type, target: subject?.id })
    : subjectId(subject),
  ...Object.entries(data ?? {}).map(([key, value]) => dataId(key, value, type)),
  ...(Array.isArray(data?.jobIds)
    ? data.jobIds.map(id => dataId('jobId', id))
    : []),
];

/**
 * An event code in words.
 * @param {string} type - The code
 * @returns {string} A heading
 */
export const words = type => {
  const text =
    typeof type === 'string'
      ? type.replaceAll(/[._-]/g, ' ').replace(/^ci\b/, 'CI')
      : 'Unknown';
  return text.charAt(0).toUpperCase() + text.slice(1);
};

/**
 * A nested record as key and value pairs, with identifiers kept for hover.
 * @param {unknown} value - A field or record
 * @param {Names} [names] - Omit for the original details
 * @returns {string} The fields
 */
export const fields = (value, names) => {
  if (Array.isArray(value)) {
    return value.map(item => fields(item, names)).join(', ');
  }
  if (value && typeof value === 'object') {
    return Object.entries(value)
      .map(([key, item]) => {
        if (names && /^(?:id|.*Ids?)$/.test(key)) {
          const ids = Array.isArray(item) ? item : [item];
          const labels = ids.map(
            id =>
              label(names, dataId(key.replace(/Ids$/, 'Id'), id)) ?? 'unknown'
          );
          return `${key.replace(/Ids?$/, '')}: ${labels.join(', ')}`;
        }
        return `${key}: ${fields(item, names)}`;
      })
      .join(' · ');
  }
  const text = String(value ?? '—');
  return names ? text.replaceAll(/[{}]/g, '') : text;
};

/**
 * A named principal, with the original identity kept in the tooltip.
 * @param {string} actor - Audit actor or event author
 * @param {Names} names - Available names
 * @returns {string} The label
 */
export const who = (actor, names) => {
  if (typeof actor !== 'string') {
    return 'Someone';
  }
  const { name: recorded, role } = actorOf(actor);
  if (
    actor.startsWith('passkey:') ||
    (role === 'token' && recorded !== 'a token')
  ) {
    return `${words(role ?? '')} “${recorded}”`;
  }
  const id = actorId(actor);
  if (actor.startsWith('oauth:')) {
    return 'An OAuth client';
  }
  if (id) {
    const name = label(names, id);
    if (id.startsWith('j_')) {
      return name ? `Job ${quoted(name)}` : 'A job';
    }
    return name ? `Person “${name}”` : 'A person';
  }
  return actorText(actor, job => label(names, dataId('jobId', job)));
};

/** What {@link who} writes itself. A name can start with the same words. */
const OWN_START =
  /^(?:(?:Passkey|Person|Token)(?= “)|An(?= OAuth client$)|A(?= (?:job|person)$)|Someone$)/;

/**
 * Who, as it reads after a comma.
 * @param {string} name - From {@link who}
 * @returns {string} e.g. `passkey “Laptop”`
 */
export const inside = name =>
  name.replace(OWN_START, start => start.toLowerCase());

/**
 * A job reference anywhere in a message.
 * @param {string} id - Job id
 * @param {Names} names - Available names
 * @param {string} [title] - Title recorded at the time
 * @returns {string|{text:string,href:string}} Linked title when the job is known
 */
export const job = (id, names, title) => {
  const jobId = dataId('jobId', id);
  const text =
    typeof title === 'string' && title ? scrubText(title) : label(names, jobId);
  return jobId
    ? { text: text || 'Untitled job', href: href(jobPath(jobId)) }
    : text || 'A job';
};

/**
 * Supplement the audit labels with the lists already loaded for filtering
 * and titles carried by live events since the lookup.
 * @param {LogEntry[]} entries - Visible records
 * @param {any[]} items - Nodes and projects
 * @returns {Names} Names for the table
 */
export const useLogNames = (entries, items) => {
  const resolved = useNames(
    entries.flatMap(references).filter(id => !id?.startsWith('p_'))
  );
  const names = Object.assign(new Map(resolved), { projects: new Map() });
  for (const item of items) {
    if (item.name) {
      names.set(item.id, item.name);
      if (item.id.startsWith('p_')) {
        names.projects.set(item.id, item);
      }
    }
  }
  for (const { type, subject, data } of entries) {
    if (
      subject &&
      typeof data?.title === 'string' &&
      (subject.kind === 'job' ||
        (type === 'request.posted' && subject.kind === 'request')) &&
      subjectId(subject) &&
      !names.has(subject.id)
    ) {
      names.set(subject.id, data.title);
    }
  }

  return names;
};

/**
 * Free-form audit data can contain objects. Only resolved references
 * can supply a structured message fragment.
 * @param {unknown} value - Recorded detail
 * @returns {string|undefined} Text, when present
 */
export const textDetail = value =>
  typeof value === 'string' ? value : undefined;
