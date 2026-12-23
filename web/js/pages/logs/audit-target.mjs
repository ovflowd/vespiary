import { approvalPath } from '../../lib/approvals.mjs';
import { href, jobPath } from '../../lib/router.mjs';
import { dataId, targetId } from '../security/names.mjs';
import { job, label, projectPart, textDetail } from './references.mjs';

/** @import {LogEntry} from './rows.mjs' */
/** @import {Part} from '../../components/log-table.mjs' */
/** @import {Names} from './references.mjs' */

/**
 * A forge issue is recorded behind the id of its project.
 * @param {string} target - Audit target, e.g. `p_1#12`
 * @returns {string|undefined} e.g. `issue #12`
 */
const issueName = target => {
  const number = /^p_\w+(#\d+)$/.exec(target)?.[1];
  return number && `issue ${number}`;
};

/**
 * The named object of an audit action and its page, when available.
 * @param {LogEntry} entry - Audit record
 * @param {Names} names - Available names
 * @returns {{name:Part,link?:string}} Display target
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
    return { name: projectPart(names, id) ?? name ?? '(unavailable)' };
  }
  if (id.startsWith('pe_')) {
    return { name: { text: name || 'a person', personId: id } };
  }
  if (id.startsWith('r_')) {
    return { name: name || 'a request', link: href(`/requests/${id}`) };
  }
  if (id.startsWith('ga_')) {
    return { name: name || '(unavailable)', link: '#/integrations/git' };
  }
  return otherTarget(type, target, name, names);
};

/**
 * Audit targets that use a section, a node or an approval reference.
 * @param {string} type - Action code
 * @param {string|undefined} rawTarget - Original target
 * @param {string} name - Any recorded name
 * @param {Names} names - Available names
 * @returns {{name:string,link?:string}} Display target
 */
const otherTarget = (type, rawTarget, name, names) => {
  const target = typeof rawTarget === 'string' ? rawTarget : '';
  const family = type.split('.')[0];
  if (family === 'node' || family === 'updates' || family === 'login-tool') {
    return {
      name: label(names, dataId('nodeId', target.split(':')[0])) ?? 'a node',
      link: family === 'updates' ? '#/updates' : '#/nodes',
    };
  }
  if (family === 'settings') {
    return { name: target };
  }
  if (type === 'memory.archive') {
    return {
      name: 'a memory',
      link: href(
        `/memory?${new URLSearchParams({ status: 'archived', id: target })}`
      ),
    };
  }
  if (family === 'approval' || family === 'decision') {
    return {
      name: 'the request',
      link: target ? href(approvalPath(target)) : undefined,
    };
  }
  return { name: name || issueName(target) || '(unavailable)' };
};
