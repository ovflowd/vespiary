import { z } from 'zod';

import { ID_PREFIX } from '#core/constants.mjs';
import { conflict, forbidden, invalid, notFound } from '#core/errors.mjs';
import { newId } from '#core/ids.mjs';
import { parseInput } from '#core/validation.mjs';
import { forUpdate } from '#store/sql.mjs';

import { LATE_NOTE, PRIVATE_DECISION } from './constants.mjs';
import { NOTE_CHOICE } from './decision-input.mjs';

/** @import { HumanRequest } from './request-types.d.ts' */
/** @import { Row } from '#store/types.d.ts' */
/** @import { Actor, Reply, ServiceDeps } from './types.d.ts' */
/** The text of a request or of a reply to one. */
export const requestTextSchema = z.string().trim().min(1).max(50_000);
export const replyProjectSchema = z.string().trim().min(1).max(100).optional();

/**
 * @param {Row} row - The request or a reply joined to its request
 * @returns {Pick<HumanRequest, 'source' | 'channelId' | 'chatKind' | 'chatId' | 'personId'>} Delivery address
 */
export const routing = row => ({
  source: row.source,
  channelId: row.channel_id ?? null,
  chatKind: row.chat_kind ?? null,
  chatId: row.chat_id ?? null,
  personId: row.person_id ?? null,
});

/**
 * Returns the thread if it can still take this reply.
 *
 * @param {Row|undefined} row - Locked thread
 * @param {string} id - Thread
 * @param {{resolution?:string,agentOnly?:boolean}} options - Reply restrictions
 * @returns {Row} The locked thread
 */
const replyTarget = (row, id, options) => {
  if (!row) {
    throw notFound(`request ${id} not found`);
  }
  if (row.kind === 'approval' && !options.resolution) {
    throw conflict(
      'use the approval flow to decide this request; whoever escalated it can close it to withdraw the question'
    );
  }
  if (options.agentOnly && row.waiting_on === 'human') {
    throw forbidden('a human must answer this request');
  }
  if (options.agentOnly && row.escalation_reason === PRIVATE_DECISION) {
    throw forbidden(
      'a human must decide this: ask with request_escalate in your own words, without quoting the private chat'
    );
  }
  if (row.status !== 'open') {
    throw conflict(
      'the request is closed. An admin or orchestrator can reopen it before you reply'
    );
  }
  return row;
};

/** A second reply, sent before the orchestrator read the first, counts too.
 *
 * @param {Row} row - Locked thread
 * @param {{agentOnly?:boolean}} options - Reply restrictions
 * @returns {boolean} Whether a person answers what the orchestrator handed them */
const answersHandOff = (row, { agentOnly }) =>
  agentOnly === false &&
  row.kind !== 'approval' &&
  Boolean(row.escalation_reason) &&
  ![LATE_NOTE, PRIVATE_DECISION].includes(row.escalation_reason);

/**
 * Retain the reply's scope after job pruning. A stale job id fails closed.
 * @param {ServiceDeps['store']} store - Transaction store
 * @param {Row} row - Locked request
 * @param {string} [projectId] - Explicit reply project
 * @returns {Promise<any>} The reply's project
 */
const replyProject = async (store, row, projectId) => {
  let jobId = row.job_id;
  if (!jobId && row.approval_ref) {
    const approval = await store.get(
      'SELECT job_id FROM approvals WHERE ref = ?',
      [row.approval_ref]
    );
    jobId = approval?.job_id;
  }
  if (jobId) {
    const job = await store.get('SELECT project_id FROM jobs WHERE id = ?', [
      jobId,
    ]);
    const linked = job?.project_id ?? jobId;
    if (projectId !== undefined && projectId !== linked) {
      throw invalid('the reply project must match the request project');
    }
    return linked;
  }
  if (projectId === undefined) {
    return null;
  }
  const project = await store.get('SELECT id FROM projects WHERE id = ?', [
    projectId,
  ]);
  if (!project) {
    throw notFound(`project ${projectId} not found`);
  }
  return projectId;
};

/**
 * Appends a reply to a request, closing it when asked.
 *
 * @param {ServiceDeps} deps - The store, transactor and clock
 * @param {string} id - The request id
 * @param {string} text - The reply
 * @param {Actor & { close?: boolean, resolution?: string, agentOnly?: boolean, projectId?: string }} options - Who replied, and whether
 * this closes the request
 * @returns {Promise<Reply>} The reply
 */
export const reply = async ({ store, tx, clock }, id, text, options) => {
  const body = parseInput(requestTextSchema, text, 'reply');
  const replyId = newId(ID_PREFIX.reply);
  const now = clock.now();

  await tx.run(async () => {
    const found = await store.get(
      `SELECT * FROM requests WHERE id = ?${forUpdate(store)}`,
      [id]
    );

    const row = replyTarget(found, id, options);
    const projectId = await replyProject(store, row, options.projectId);
    // Every reader hears this event, and the chat's id can name a person.
    const { chatId: _chatId, ...route } = routing(row);

    await store.run(
      'INSERT INTO replies (id, request_id, text, by, at, project_id) VALUES (?, ?, ?, ?, ?, ?)',
      [replyId, id, body, options.by, now, projectId]
    );
    const closing = Boolean(options.close);
    const returned = !closing && answersHandOff(row, options);

    await store.run(
      `UPDATE requests SET answered_revision = revision, waiting_on = 'none', updated_at = ?${closing ? ", status = 'closed', closed_at = ?, closed_by = ?, close_reason = ?" : ''} WHERE id = ?`,
      closing
        ? [now, now, options.by, options.resolution ?? 'answered', id]
        : [now, id]
    );
    // A new revision, so that the orchestrator is woken for it again.
    if (returned) {
      await store.run(
        "UPDATE requests SET waiting_on = 'agent', revision = revision + 1, wake_at = NULL, stale_at = NULL WHERE id = ?",
        [id]
      );
    }
    await tx.append(
      'request.replied',
      { kind: 'request', id },
      {
        requestId: id,
        replyId,
        by: options.by,
        ...route,
        closed: closing,
      }
    );

    if (closing) {
      await tx.append(
        'request.closed',
        { kind: 'request', id },
        { requestId: id, by: options.by }
      );
    }
  });

  return {
    id: replyId,
    requestId: id,
    text: body,
    by: options.by,
    at: now,
    deliveredAt: null,
  };
};

/** Complete a linked thread in the same transaction as the human decision.
 * @param {ServiceDeps} deps - Store
 * @param {string} ref - Approval reference
 * @param {string} state - Final approval state
 * @param {{by:string,choice?:{option:string,note?:string,clarify?:boolean}|null}} [answer] - Decider and selected response
 */
export const settleRequest = async (
  deps,
  ref,
  state,
  { by, choice } = { by: 'Vespiary' }
) => {
  const request = await deps.store.get(
    `SELECT r.id, r.chat_kind, a.summary FROM requests r JOIN approvals a ON r.approval_ref = a.ref
     WHERE a.ref = ? AND r.status = 'open'`,
    [ref]
  );
  if (!request) {
    return;
  }
  if (choice?.clarify && choice.note) {
    await deps.store.run(
      "UPDATE requests SET kind = 'question', waiting_on = 'human', approval_ref = NULL WHERE id = ?",
      [request.id]
    );
    await reply(deps, request.id, choice.note, { by, close: false });
    return;
  }
  const decision = state === 'approved' ? 'Yes' : 'No';
  // The orchestrator may not answer a private question it asked an owner about,
  // so their note is the answer.
  const written =
    request.chat_kind === 'dm' && choice?.option === NOTE_CHOICE
      ? choice.note
      : undefined;
  await reply(
    deps,
    request.id,
    written ??
      `${choice?.option ?? decision}. Approval ${ref} ${state}.\n${request.summary}`,
    {
      by,
      close: true,
      resolution: state,
    }
  );
};
