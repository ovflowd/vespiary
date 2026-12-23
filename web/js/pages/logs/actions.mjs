import { senderText } from '../../lib/actors.mjs';
import { AUDIT_ACTIONS, SELF_APPROVED } from '../../lib/audit-actions.mjs';
import {
  isRequestSender,
  actorId,
  dataId,
  targetId,
} from '../security/names.mjs';
import { auditTarget } from './audit-target.mjs';
import { grantMessage } from './git-grant.mjs';
import { inside, label, projectPart, textDetail, who } from './references.mjs';

/** @import {LogEntry} from './rows.mjs' */
/** @import {Part} from '../../components/log-table.mjs' */
/** @import {Message,Names} from './references.mjs' */

/**
 * A secondary name or fact when the action has one.
 * @param {LogEntry} entry - Audit record
 * @param {Names} names - Available names
 * @param {boolean} named - Whether the target is named already
 * @returns {Part|undefined} Additional context
 */
const detailOf = ({ type, subject, data }, names, named) => {
  if (type === 'login-tool.install') {
    return [data.tool, data.outcome].filter(Boolean).join(' · ') || undefined;
  }
  if (type === 'memory.archive') {
    return textDetail(data.reason);
  }
  if (type.startsWith('updates.')) {
    return textDetail(data.version ?? data.to);
  }
  if (type.startsWith('oauth.')) {
    return textDetail(data.client);
  }
  if (type.startsWith('orchestrator.')) {
    return textDetail(data.orchestrator);
  }
  if (type === 'git.mapping.set') {
    return label(names, dataId('accountId', data.accountId, type));
  }
  if (type.startsWith('source.write.')) {
    return (
      projectPart(names, dataId('project', data.project, type)) ??
      textDetail(data.project)
    );
  }
  if (!named && subject) {
    return (
      projectPart(names, targetId({ action: type, target: subject.id })) ??
      textDetail(data.name)
    );
  }
  return (
    projectPart(names, dataId('projectId', data.projectId)) ??
    textDetail(data.summary)
  );
};

/**
 * Who did it. The row shows it on a line of its own, so a long title cannot
 * push it out of sight and no title can read as it.
 *
 * @param {LogEntry} entry - Audit record
 * @param {Names} names - Available names
 * @returns {Part[]} e.g. `the CLI`
 */
const author = ({ actor, type }, names) => {
  const raw = actor?.name ?? '';
  const sender = isRequestSender(type, actor?.via);
  const personId = sender ? null : actorId(raw, type, actor?.personId);
  const text = inside(sender ? senderText(raw) : who(raw, names));
  return personId?.startsWith('pe_')
    ? [{ text, personId, actor: raw, via: actor?.via }]
    : [text];
};

/**
 * What an audited action was done to and by whom: the row's heading says what
 * it was. It uses the recorded actor and target, not a live subject.
 *
 * @param {LogEntry} entry - Audit record
 * @param {Names} names - Available names
 * @returns {Message | null} The action, or null for one without words
 */
export const auditMessage = (entry, names) => {
  const { type, data } = entry;
  const title = AUDIT_ACTIONS.get(type);
  if (!title) {
    return null;
  }
  if (type === 'git.grant') {
    return { ...grantMessage(entry, names), label: title };
  }
  const { name, link } = auditTarget(entry, names);
  if (type === 'updates.applied' && data.ok === false) {
    return {
      label: 'Update failed',
      parts: [name ?? 'A node', data.error ? `: ${data.error}` : ''],
      href: link,
    };
  }
  /** @type {Part[]} */
  const parts = [
    name,
    detailOf(entry, names, Boolean(name)),
    data.selfApproved === true ? SELF_APPROVED : undefined,
  ]
    .filter(part => part !== undefined)
    .flatMap((part, index) => (index ? [' · ', part] : [part]));
  return {
    label: title,
    parts,
    by: author(entry, names),
    href: link,
  };
};
