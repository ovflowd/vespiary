import { senderText } from '../../lib/actors.mjs';
import {
  isRequestSender,
  actorId,
  dataId,
  targetId,
} from '../security/names.mjs';
import { auditTarget } from './audit-target.mjs';
import { grantMessage } from './git-grant.mjs';
import { label, projectPart, textDetail, who } from './references.mjs';

/** @import {LogEntry} from './rows.mjs' */
/** @import {Part} from '../../components/log-table.mjs' */
/** @import {Message,Names} from './references.mjs' */

/** Audit phrases follow the actor. An @ stands for the named target. */
const ACTIONS = new Map([
  ['account.create', 'added account @'],
  ['account.delete', 'removed account @'],
  ['account.credential.replace', 'replaced credentials for account @'],
  ['account.update', 'updated account @'],
  ['account.test', 'tested account @'],
  ['account.login.start', 'started signing in to @'],
  ['account.login.finish', 'signed in to @'],
  ['account.login.fail', 'failed to sign in to @'],
  ['approval.request', 'requested approval for @'],
  ['decision.request', 'asked for a decision on @'],
  ['decision.answer', 'answered @'],
  ['approval.approve', 'approved @'],
  ['approval.standing-rule', 'approved @ by standing rule'],
  ['standing-approval.create', 'created a standing approval'],
  ['standing-approval.edit', 'edited a standing approval'],
  ['standing-approval.revoke', 'revoked a standing approval'],
  ['approval.deny', 'denied @'],
  ['approval.cancel', 'withdrew @'],
  ['attachment.save', 'saved an attachment'],
  ['attachment.discard', 'discarded an attachment'],
  ['auth.invite.create', 'invited @'],
  ['auth.invite.revoke', 'revoked an invitation'],
  ['auth.login', 'signed in'],
  ['auth.login.failed', 'failed to sign in'],
  ['auth.logout', 'signed out'],
  ['auth.passkey.add', 'added a passkey'],
  ['auth.passkey.remove', 'removed a passkey'],
  ['auth.passkey.update', 'updated a passkey'],
  ['auth.session.revoke', 'revoked a session'],
  ['auth.session.revoke-all', 'revoked all sessions'],
  ['auth.setup-code', 'created a setup code'],
  ['board.set', 'updated the board'],
  ['catalog.available', 'listed available tools and skills for @'],
  ['cluster.join', 'joined the cluster'],
  ['cluster.join.refused', 'was refused entry to the cluster'],
  ['git.account.create', 'added Git account @'],
  ['git.account.update', 'updated Git account @'],
  ['git.account.delete', 'removed Git account @'],
  ['git.account.permissions', 'updated Git permissions for @'],
  ['git.account.permission-request', 'requested Git permissions for @'],
  ['git.account.signin', 'signed in to Git account @'],
  ['git.branch.deleted', 'deleted a branch in @'],
  ['git.branch.restored', 'restored a branch in @'],
  ['git.policy.update', 'updated the Git policy'],
  ['git.mapping.set', 'set the Git mapping for @'],
  ['git.mapping.delete', 'removed the Git mapping for @'],
  ['git.profile.create', 'added Git profile @'],
  ['git.profile.update', 'updated Git profile @'],
  ['git.profile.delete', 'removed Git profile @'],
  ['git.sign', 'signed with Git profile @'],
  ['integration.terms', 'acknowledged integration terms'],
  ['integration.test', 'tested an integration'],
  ['janitor.run', 'ran cleanup'],
  ['job.enqueue', 'queued @'],
  ['ci.fix', 'queued CI fix @'],
  ['job.spawn', 'spawned @'],
  ['job.stack', 'updated the stack for @'],
  ['job.cancel', 'cancelled @'],
  ['job.delete', 'deleted @'],
  ['followup.queue', 'queued a job for review follow-ups'],
  ['followup.dismiss', 'closed review follow-ups'],
  ['followup.reopen', 'opened review follow-ups again'],
  ['alert.dismiss', 'dismissed alerts for everyone'],
  ['followup.export', 'exported a review follow-up as an issue'],
  ['review.transition', 'updated the review loop for @'],
  ['review.extended', 'automatically extended the review loop for @'],
  ['review.stop', 'stopped review autopilot for @'],
  ['review.pause', 'paused the review loop for @'],
  ['review.resume', 'resumed the review loop for @'],
  ['review.cancel', 'cancelled the review loop for @'],
  ['job.model', 'changed the model for @'],
  ['job.move', 'moved @'],
  ['job.node', 'changed the node for @'],
  ['job.park', 'parked @'],
  ['job.priority', 'changed the priority of @'],
  ['job.push', 'pushed the branch for @'],
  ['job.push.failed', 'could not push the branch for @'],
  ['job.recover-push', 'recovered the push for @'],
  ['job.recover-push.requested', 'requested push recovery for @'],
  ['job.recover-push.failed', 'could not recover the push for @'],
  ['job.run-again', 'ran @ again'],
  ['job.rerun', 'ran another copy of @'],
  ['job.resume', 'resumed @'],
  ['capacity.reset', 'reset learned job memory estimates'],
  ['job.retry', 'retried @'],
  ['jobs.delete', 'deleted jobs'],
  ['login-tool.install', 'requested a login tool installation on @'],
  ['mcp-server.failure', 'could not apply a catalog change'],
  ['mcp-server.sync', 'refreshed the MCP Registry'],
  ['mcp-server.source', 'changed a default marketplace source'],
  ['mcp-server.call', 'called an MCP tool'],
  ['mcp-server.decision', 'checked permission to call an MCP tool'],
  ['memory.create', 'saved a memory'],
  ['memory.update', 'edited a memory'],
  ['memory.import', 'imported a memory'],
  ['memory.pin', 'pinned or unpinned a memory'],
  ['memory.archive', 'archived a memory'],
  ['memory.restore', 'restored a memory'],
  ['memory.delete', 'deleted a memory'],
  ['memory.approve', 'accepted a suggested memory'],
  ['memory.reject', 'discarded a suggested memory'],
  ['memory.merge', 'merged two memories'],
  ['merge.repair', 'attempted conflict repair for @'],
  ['merge.gate-repair', 'started a check repair for @'],
  ['merge.approval', 'verified the repaired candidate for @'],
  ['merge.settings', 'updated merge queue settings'],
  ['mcp.confirm.accepted', 'confirmed an MCP action'],
  ['mcp.confirm.declined', 'declined an MCP action'],
  ['mcp.session', 'opened an MCP session'],
  ['models.pull', 'requested a model download'],
  ['models.finished', 'finished a model download'],
  ['models.remove', 'removed a model'],
  ['messaging.brief', 'sent a briefing'],
  ['messaging.notify', 'sent a notification'],
  ['messaging.channel.create', 'added a messaging channel'],
  ['messaging.channel.delete', 'removed a messaging channel'],
  ['messaging.channel.group', 'changed a channel group'],
  ['messaging.channel.pair', 'paired a channel'],
  ['messaging.channel.test', 'tested a channel'],
  ['messaging.channel.update', 'updated a channel'],
  ['messaging.channel.connect', 'connected a channel'],
  ['messaging.channel.disconnect', 'disconnected a channel'],
  ['messaging.channel.logout', 'signed out of a channel'],
  ['node.capabilities', 'updated capabilities on @'],
  ['node.drain', 'started draining @'],
  ['node.undrain', 'stopped draining @'],
  ['node.remove', 'removed @'],
  ['node.files.accept', 'accepted a file on @'],
  ['node.files.reject', 'rejected a file on @'],
  ['node.files.fetch', 'fetched a file from @'],
  ['node.files.policy', 'changed the file policy on @'],
  ['node.files.put', 'sent a file to @'],
  ['node.files.queue', 'queued a file for @'],
  ['node.files.unqueue', 'cancelled a file transfer to @'],
  ['oauth.authorize', 'authorized an OAuth client'],
  ['oauth.client.register', 'registered an OAuth client'],
  ['oauth.client.remove', 'removed an OAuth client'],
  ['oauth.deny', 'denied OAuth access'],
  ['oauth.replay', 'reused an OAuth token'],
  ['oauth.token', 'obtained an OAuth token'],
  ['orchestrator.add', 'added an orchestrator'],
  ['orchestrator.remove', 'removed an orchestrator'],
  ['orchestrator.update', 'updated an orchestrator'],
  ['orchestrator.start', 'started the orchestrator'],
  ['orchestrator.stop', 'stopped the orchestrator'],
  ['orchestrator.restart', 'restarted the orchestrator'],
  ['orchestrator.nudge', 'woke the orchestrator'],
  ['person.create', 'added @'],
  ['person.update', 'updated @'],
  ['person.delete', 'removed @'],
  ['person.link', 'linked an identity to @'],
  ['person.link-code', 'created a link code for @'],
  ['person.unlink', 'unlinked an identity from @'],
  ['person.permissions', 'changed permissions for @'],
  ['project.create', 'created project @'],
  ['project.update', 'updated project @'],
  ['project.delete', 'removed project @'],
  ['project.import', 'imported project @'],
  ['queue.clear', 'cleared the queue'],
  ['queue.enqueue', 'queued @'],
  ['queue.cancel', 'cancelled @'],
  ['queue.move', 'moved @'],
  ['queue.priority', 'changed the priority of @'],
  ['queue.park', 'parked @'],
  ['queue.resume', 'resumed @'],
  ['request.post', 'opened @'],
  ['request.auto_answer', 'automatically answered @'],
  ['request.escalate', 'requested approval for @'],
  ['request.close_obsolete', 'closed obsolete requests'],
  ['request.close', 'closed @'],
  ['request.reopen', 'reopened @'],
  ['request.reply', 'replied to @'],
  ['issue.link', 'linked issues to @'],
  ['issue.comment.attempt', 'attempted a comment on @'],
  ['issue.comment', 'commented on @'],
  ['issue.update.attempt', 'attempted to update @'],
  ['issue.update', 'updated @'],
  ['runner.login', 'signed in a runner'],
  ['runner.pair', 'paired a runner'],
  ['runner.message', 'sent a runner message'],
  ['runner.pool.add', 'added a runner pool'],
  ['runner.pool.rm', 'removed a runner pool'],
  ['runner.pool.set', 'updated a runner pool'],
  ['runner.secret.set', 'updated a runner secret'],
  ['runner.start', 'started a runner'],
  ['runner.stop', 'stopped a runner'],
  ['runner.drain', 'started draining a runner'],
  ['runner.restart', 'restarted a runner'],
  ['secret.create', 'added a secret'],
  ['secret.delete', 'removed a secret'],
  ['secret.rotate', 'rotated a secret'],
  ['settings.set', 'changed @ settings'],
  ['settings.replace', 'replaced @ settings'],
  ['settings.update', 'updated @ settings'],
  ['source.pull', 'pulled the latest source'],
  ['source.remote.create', 'added a remote'],
  ['source.remote.delete', 'removed a remote'],
  ['source.remote.pin', 'pinned a remote host key'],
  ['source.remote.repin', 'replaced a remote host key'],
  ['source.remote.test', 'tested a remote'],
  ['source.remote.update', 'updated a remote'],
  ['source.write.applied', 'applied source changes'],
  ['source.write.failed', 'could not apply source changes'],
  ['source.write.conflict', 'found conflicting source changes'],
  ['source.write.denied', 'was denied a source write'],
  ['store.backup', 'backed up the store'],
  ['token.create', 'created token @'],
  ['token.revoke', 'revoked token @'],
  ['updates.apply', 'requested an update on @'],
  ['updates.applied', 'applied an update on @'],
  ['updates.cancel', 'cancelled an update on @'],
  ['updates.cancel.request', 'requested cancellation of an update on @'],
  ['work.claim', 'claimed work'],
  ['work.release', 'released work'],
]);

/**
 * A secondary name or fact when the action has one.
 * @param {LogEntry} entry - Audit record
 * @param {Names} names - Available names
 * @param {boolean} named - Whether the phrase already includes the target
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
 * @param {LogEntry} entry - Audit record
 * @param {Names} names - Available names
 * @param {string|undefined} before - Action before the target
 * @returns {Part[]} Actor and action
 */
const auditPrefix = ({ actor, type }, names, before) => {
  const raw = actor?.name ?? '';
  const sender = isRequestSender(type, actor?.via);
  const personId = sender ? null : actorId(raw, type, actor?.personId);
  const text = sender ? senderText(raw) : who(raw, names);
  return personId?.startsWith('pe_')
    ? [{ text, personId, actor: raw, via: actor?.via }, ` ${before}`]
    : [`${text} ${before}`];
};

/**
 * Administrative actions use the audit actor and target, not a live subject.
 * @param {LogEntry} entry - Audit record
 * @param {Names} names - Available names
 * @returns {Message | null} The action
 */
export const auditMessage = (entry, names) => {
  const { type, data } = entry;
  if (type === 'git.grant') {
    return grantMessage(entry, names);
  }
  const phrase = ACTIONS.get(type);
  if (!phrase) {
    return null;
  }
  const { name, link } = auditTarget(entry, names);
  if (type === 'updates.applied' && data.ok === false) {
    return {
      parts: [`Update failed on ${name}`, data.error ? `: ${data.error}` : ''],
      href: link,
    };
  }
  const [before, after] = phrase.split('@');
  const parts = auditPrefix(entry, names, before);
  if (after !== undefined) {
    parts.push(name, after);
  }
  const detail = detailOf(entry, names, after !== undefined);
  if (typeof detail === 'string') {
    parts.push(` · ${detail}`);
  } else if (detail) {
    parts.push(' · ', detail);
  }
  return { parts, href: link };
};
