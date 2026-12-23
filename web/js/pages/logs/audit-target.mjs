import { approvalPath } from '../../lib/approvals.mjs';
import { platformLabel } from '../../lib/format.mjs';
import { kindInfo } from '../../lib/integration-kinds.mjs';
import { href, jobPath } from '../../lib/router.mjs';
import { settingName } from '../../lib/setting-names.mjs';
import { dataId, targetId } from '../security/names.mjs';
import { job, label, projectPart, textDetail } from './references.mjs';

/** @import {LogEntry} from './rows.mjs' */
/** @import {Part} from '../../components/log-table.mjs' */
/** @import {Names} from './references.mjs' */

/**
 * A forge issue is recorded behind the id of its project.
 * @param {string} target - Audit target, e.g. `p_1#12`
 * @returns {string|undefined} e.g. `Issue #12`
 */
const issueName = target => {
  const number = /^p_\w+(#\d+)$/.exec(target)?.[1];
  return number && `Issue ${number}`;
};

/**
 * The object of an audit action, unless it has no name, and its page.
 * @param {LogEntry} entry - Audit record
 * @param {Names} names - Available names
 * @returns {{name?:Part,link?:string}} Display target
 */
export const auditTarget = ({ type, subject, data }, names) => {
  const target = subject?.id;
  const id = targetId({ action: type, target }) ?? '';
  const name =
    label(names, id) || [data.label, data.name, data.title].find(textDetail);
  if (id.startsWith('j_') && type !== 'job.delete') {
    return { name: job(id, names, name), link: href(jobPath(id)) };
  }
  if (id.startsWith('p_')) {
    return { name: projectPart(names, id) ?? name };
  }
  if (id.startsWith('pe_')) {
    return { name: { text: name || 'A person', personId: id } };
  }
  if (id.startsWith('r_')) {
    return { name, link: href(`/requests/${id}`) };
  }
  if (id.startsWith('ga_')) {
    return { name, link: '#/integrations/git' };
  }
  return otherTarget(type, target, name, names);
};

/** What an approval is called in chat and on its card. */
const APPROVAL_REF = /^[A-Z0-9]{4}$/;

/** @param {string} target - A recorded key
 * @param {string} name - What it is called, the key itself when unknown
 * @returns {string|undefined} The name of a known one */
const named = (target, name) => (name === target ? undefined : name);

/** How a target that is no record reads, by the family of its actions.
 * @type {Map<string, (target: string) => string | undefined>} */
const NAMED = new Map([
  // A kind without a name is an id of the integration.
  ['integration', target => named(target, kindInfo(target).label)],
  ['messaging', target => named(target, platformLabel(target))],
  ['settings', settingName],
  ['approval', target => APPROVAL_REF.exec(target)?.[0]],
  ['decision', target => APPROVAL_REF.exec(target)?.[0]],
]);

/**
 * Audit targets that use a section, a node or an approval reference.
 * @param {string} type - Action code
 * @param {string|undefined} rawTarget - Original target
 * @param {string|undefined} recorded - Any recorded name
 * @param {Names} names - Available names
 * @returns {{name?:string,link?:string}} Display target
 */
const otherTarget = (type, rawTarget, recorded, names) => {
  const target = typeof rawTarget === 'string' ? rawTarget : '';
  const family = type.split('.')[0] ?? '';
  if (['node', 'updates', 'login-tool'].includes(family)) {
    return {
      name: label(names, dataId('nodeId', target.split(':')[0])),
      link: family === 'updates' ? '#/updates' : '#/nodes',
    };
  }
  const name = recorded ?? (target ? NAMED.get(family)?.(target) : undefined);
  if (type === 'memory.archive') {
    return {
      name,
      link: href(
        `/memory?${new URLSearchParams({ status: 'archived', id: target })}`
      ),
    };
  }
  if (target && ['approval', 'decision'].includes(family)) {
    return { name, link: href(approvalPath(target)) };
  }
  return { name: name ?? issueName(target) };
};
