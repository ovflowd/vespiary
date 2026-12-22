import { actorId, dataId } from '../security/names.mjs';
import { job, label, projectPart, who } from './references.mjs';

/** @import {LogEntry} from './rows.mjs' */
/** @import {Message,Names} from './references.mjs' */

/**
 * A grant's purpose describes how the job will use the credentials.
 * @param {LogEntry} entry - The grant
 * @param {Names} names - Available names
 * @returns {Message} The grant
 */
export const grantMessage = ({ actor, subject, data }, names) => {
  const raw = actor?.name ?? '';
  const source = actorId(raw);
  const target = typeof subject?.id === 'string' ? subject.id : '';
  const project = projectPart(names, dataId('projectId', data.projectId));
  const account =
    label(names, dataId('gitAccountId', target)) ?? 'a Git account';
  let purpose = '';
  if (data.purpose === 'push') {
    purpose = ' for a push';
  } else if (data.purpose === 'job') {
    purpose = ' for the job';
  }
  return {
    parts: [
      source?.startsWith('j_') ? job(source, names) : who(raw, names),
      ` received Git credentials from ${account}${purpose}`,
      ...(project ? [' (', project, ')'] : []),
    ],
    href: target ? '#/integrations/git' : undefined,
  };
};
