import { z } from 'zod';

import { can } from '#access/index.mjs';
import { ID_PREFIX } from '#core/constants.mjs';
import { conflict, hasErrorCode, invalid, notFound } from '#core/errors.mjs';
import { newId } from '#core/ids.mjs';
import { bindOperations } from '#core/operations.mjs';
import { initialWaitingOn } from '#core/request-routing.mjs';
import { parseInput } from '#core/validation.mjs';
import { forUpdate } from '#store/sql.mjs';

import {
  MAX_OPEN_PER_ACCOUNT,
  PRIVATE_DECISION,
  REQUEST_TITLE_MAX,
} from './constants.mjs';
import { prioritySchema } from './input-schemas.mjs';
import { requestNotices as notices } from './notification-query.mjs';
import { markDelivered, parentOf } from './request-delivery.mjs';
import {
  answerBacklog,
  prepare,
  dispatch,
  escalate,
} from './request-dispatch.mjs';
import { MISSED, missedFollowUp } from './request-follow-up.mjs';
import { alertBlocker, closeObsolete } from './request-maintenance.mjs';
import { countGroups, countMatching } from './request-query.mjs';
import {
  get,
  list,
  listOpen,
  markRepliesSeen,
  mine,
  owedInChat,
  unanswered,
  undeliveredReplies,
  countOpen,
} from './request-read.mjs';
import {
  checkStale,
  countBehind,
  countStale,
  handOff,
  recordWake,
  restoreOwed,
} from './request-sla.mjs';
import { reply, requestTextSchema } from './request-thread.mjs';

/** @import { Row } from '#store/types.d.ts' */

export { replyProjectSchema, requestTextSchema } from './request-thread.mjs';
/** @import { Actor, HumanRequest, RequestDeps, ServiceDeps } from './types.d.ts' */
/** @import { BoundOperations } from './types.d.ts' */

export const postSchema = z.strictObject({
  kind: z.enum(['question', 'approval', 'info', 'blocker']).default('question'),
  options: z
    .tuple([
      z.string().trim().min(1).max(200),
      z.string().trim().min(1).max(200),
    ])
    .optional(),
  timeoutSec: z.int().min(5).max(86400).optional(),
  jobId: z.string().min(1).nullable().optional(),
  requesterId: z.string().optional(),
  title: z.string().trim().min(1).max(200).optional(),
  text: requestTextSchema,
  source: z.enum(['mcp', 'chat', 'web', 'cli']),
  quotedMessageId: z.string().optional(),
  channelId: z.string().min(1).nullable().optional(),
  chatKind: z.enum(['group', 'dm']).nullable().optional(),
  chatId: z.string().min(1).nullable().optional(),
  personId: z.string().min(1).nullable().optional(),
  fromLabel: z.string().trim().min(1).max(200),
  sessionId: z.string().min(1).max(200).nullable().optional(),
  accountRef: z.string().min(1).max(200).nullable().optional(),
  forwarded: z.boolean().default(false),
  // Set by the server alone: an admin posted it over the CLI, API or MCP.
  fromOwner: z.boolean().default(false),
  priority: prioritySchema.default(0),
});

/**
 * A title from the first line of a request's text.
 *
 * @param {string} text - The request's text
 * @returns {string} The title, shortened with an ellipsis when long
 */
const titleFrom = text => {
  const line = text.split('\n', 1)[0]?.trim() ?? '';

  if (line.length > REQUEST_TITLE_MAX) {
    return `${line.slice(0, REQUEST_TITLE_MAX - 3)}...`;
  }

  return line || 'request';
};

/**
 * Refuses a post from a caller that already has too many open requests.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} accountRef - The caller
 * @returns {Promise<void>}
 */
const assertUnderOpenLimit = async ({ store }, accountRef) => {
  const open = await store.get(
    "SELECT COUNT(*) AS n FROM requests WHERE account_ref = ? AND status = 'open'",
    [accountRef]
  );

  if (Number(open?.n) >= MAX_OPEN_PER_ACCOUNT) {
    throw conflict(
      `${open?.n} requests from this caller are still open: wait for replies before posting more`
    );
  }
};

/**
 * @param {ServiceDeps} deps - Transaction store
 * @param {z.output<typeof postSchema>} data - Validated request
 * @param {{ id:string, title:string, now:number, parentRequestId:string|null, waitingOn:'agent'|'human' }} row - Daemon metadata
 */
const insertRequest = async (
  deps,
  data,
  { id, title, now, parentRequestId, waitingOn }
) => {
  await deps.store.run(
    `INSERT INTO requests (id, title, text, source, channel_id, chat_kind, chat_id, person_id, from_label,
         session_id, account_ref, status, priority, created_at, updated_at, parent_request_id, kind, job_id, requester_id, waiting_on)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      title,
      data.text,
      data.source,
      data.channelId ?? null,
      data.chatKind ?? null,
      data.chatId ?? null,
      data.personId ?? null,
      data.fromLabel,
      data.sessionId ?? null,
      data.accountRef ?? null,
      data.priority,
      now,
      now,
      parentRequestId,
      data.kind,
      data.jobId ?? null,
      data.requesterId ?? null,
      waitingOn,
    ]
  );
};

/**
 * Who may answer a request. Words that send a worker's or a member's question
 * to an owner must not send an owner's own message back to them: nobody else
 * would see it, so it goes to the orchestrator.
 *
 * @param {RequestDeps} deps - People
 * @param {{ kind: string, text: string, title?: string, source: string, personId?: string | null, fromOwner?: boolean }} request
 * - The request
 * @returns {Promise<'agent' | 'human'>} The queue it joins
 */
const waitingOnFor = async (
  { people },
  { kind, text, title, source, personId, fromOwner }
) => {
  const routed = initialWaitingOn(kind, text, title);
  if (routed === 'agent' || kind === 'approval') {
    return routed;
  }
  if (fromOwner) {
    return 'agent';
  }
  if (!personId || !['chat', 'web'].includes(source)) {
    return routed;
  }

  try {
    const person = await people.get(personId, { idOnly: true });

    return can(person, 'decision.authorize') ? 'agent' : routed;
  } catch (error) {
    if (hasErrorCode(error, 'E_NOT_FOUND')) {
      return routed;
    }

    throw error;
  }
};

/**
 * Posts a message for the orchestrator.
 *
 * @param {RequestDeps} deps - The store, transactor and clock
 * @param {z.input<typeof postSchema>} input - The text, where it came from
 * and how to answer
 * @returns {Promise<HumanRequest>} The request
 */
const post = async (deps, input) => {
  const { tx, clock } = deps;
  const data = parseInput(postSchema, input, 'request');
  // An approval repeats the text to every owner.
  if (data.chatKind === 'dm' && data.kind === 'approval') {
    throw invalid('A private chat cannot post an approval');
  }
  const id = newId(ID_PREFIX.request);
  const now = clock.now();
  const title = data.title ?? titleFrom(data.text);
  const queue = await waitingOnFor(deps, data);
  // No owner reads a private chat, so none could answer it: the orchestrator
  // asks them in its own words, and may not answer it itself.
  const needsOwner = data.chatKind === 'dm' && queue === 'human';
  const waitingOn = needsOwner ? 'agent' : queue;
  if (data.kind === 'blocker') {
    data.priority = Math.max(1, data.priority);
  }

  await tx.run(async () => {
    if (data.accountRef) {
      await assertUnderOpenLimit(deps, data.accountRef);
    }

    data.requesterId ??= data.personId ?? data.fromLabel;
    const answer = await prepare(deps, data, waitingOn);
    const parentRequestId = await parentOf(deps, data);
    await insertRequest(deps, data, {
      id,
      title,
      now,
      parentRequestId,
      waitingOn,
    });
    if (needsOwner) {
      await deps.store.run(
        'UPDATE requests SET escalation_reason = ? WHERE id = ?',
        [PRIVATE_DECISION, id]
      );
    }
    await tx.append(
      'request.posted',
      { kind: 'request', id },
      {
        requestId: id,
        title,
        kind: data.kind,
        pending: !answer && waitingOn === 'agent',
        waitingOn: answer ? 'none' : waitingOn,
        source: data.source,
        from: data.fromLabel,
        personId: data.personId ?? null,
        channelId: data.channelId ?? null,
        priority: data.priority,
        ...(data.forwarded && { forwarded: true }),
      }
    );
    await dispatch(deps, id, data, { answer, waitingOn });
  });

  return get(deps, id);
};

/**
 * @param {RequestDeps} deps - Tokens
 * @param {Row} row - Stored thread
 * @returns {Promise<boolean>} Whether the CLI socket or an admin token sent it
 */
const postedByAdmin = async ({ store }, row) => {
  if (row.person_id || !['cli', 'mcp'].includes(row.source)) {
    return false;
  }
  if (row.requester_id === 'cli') {
    return true;
  }
  const token = await store.get(
    "SELECT 1 FROM api_tokens WHERE id = ? AND role = 'admin'",
    [row.requester_id]
  );

  return Boolean(token);
};

/**
 * @param {RequestDeps} deps - People
 * @param {Row} row - Thread being reopened
 * @returns {Promise<'agent' | 'human'>} The queue it joins
 */
const reopenQueue = async (deps, row) => {
  // A private chat waits for no person (see `post`), and one that waited for
  // an owner stays theirs to decide.
  if (row.chat_kind === 'dm' && row.kind !== 'approval') {
    if (row.escalation_reason) {
      await deps.store.run(
        'UPDATE requests SET escalation_reason = ? WHERE id = ?',
        [PRIVATE_DECISION, row.id]
      );
    }
    return 'agent';
  }
  if (row.escalation_reason) {
    return 'human';
  }
  const fromOwner = await postedByAdmin(deps, row);

  return waitingOnFor(deps, {
    kind: row.kind,
    text: row.text,
    title: row.title,
    source: row.source,
    personId: row.person_id,
    fromOwner,
  });
};

/**
 * Locks a request for a change of its status, and says whether whoever closes
 * it has not heard its requester yet.
 *
 * @param {RequestDeps} deps - The store and clock
 * @param {string} id - The request id
 * @param {Partial<Actor> & { agentOnly?: boolean }} closer - Who closes it
 * @returns {Promise<{ row: Row, untold: boolean }>} The row and the answer
 */
const lockThread = async (deps, id, closer) => {
  const { store } = deps;
  const row = await store.get(
    `SELECT * FROM requests WHERE id = ?${forUpdate(store)}`,
    [id]
  );
  if (!row) {
    throw notFound(`request ${id} not found`);
  }
  const untold = await missedFollowUp(deps, row, closer);

  return { row, untold };
};

/**
 * Closes an open request, or reopens a closed one, recording who closed it.
 *
 * @param {RequestDeps} deps - The store, transactor and clock
 * @param {string} id - The request id
 * @param {Actor} actor - Who changed it
 * @param {'open' | 'closed'} status - Its new status
 * @returns {Promise<HumanRequest>} The request
 */
const setStatus = async (deps, id, actor, status) => {
  const { store, tx, clock } = deps;
  const closing = status === 'closed';

  const missed = await tx.run(async () => {
    const now = clock.now();
    const { row, untold } = await lockThread(deps, id, closing ? actor : {});
    if (untold) {
      return true;
    }
    const waitingOn = await (closing
      ? Promise.resolve(/** @type {const} */ ('none'))
      : reopenQueue(deps, row));
    const { changes } = await store.run(
      `UPDATE requests SET status = ?, waiting_on = ?, wake_at = NULL, stale_at = NULL, close_reason = NULL, revision = revision + ?, updated_at = ?, closed_at = ?, closed_by = ?
       WHERE id = ? AND status = ? AND kind <> 'approval' AND COALESCE(close_reason,'') NOT IN ('obsolete','info')
       ${actor.agentOnly ? "AND waiting_on <> 'human' AND (status <> 'open' OR COALESCE(escalation_reason,'') <> ?)" : ''}`,
      [
        status,
        waitingOn,
        closing ? 0 : 1,
        now,
        closing ? now : null,
        closing ? actor.by : null,
        id,
        closing ? 'open' : 'closed',
        ...(actor.agentOnly ? [PRIVATE_DECISION] : []),
      ]
    );

    if (changes !== 1) {
      if (row.status !== status) {
        throw conflict(
          'this request is managed by its approval or job lifecycle'
        );
      }
      throw conflict(`request ${id} is already ${status}`);
    }

    await tx.append(
      closing ? 'request.closed' : 'request.reopened',
      { kind: 'request', id },
      { requestId: id, by: actor.by, waitingOn }
    );
    // Closing it ended its alert for good.
    if (row.kind === 'blocker' && waitingOn === 'human') {
      await alertBlocker(deps, id);
    }

    return false;
  });

  // Thrown outside: what was noted about telling the orchestrator stays.
  if (missed) {
    throw conflict(MISSED);
  }

  return get(deps, id);
};

/**
 * Closes an open request.
 *
 * @param {RequestDeps} deps - The store, transactor and clock
 * @param {string} id - The request id
 * @param {Actor} actor - Who closed it
 * @returns {Promise<HumanRequest>} The closed request
 */
const close = async (deps, id, actor) => {
  const asked = await deps.store.get(
    `SELECT a.ref FROM requests r JOIN approvals a ON a.ref = r.approval_ref
      WHERE r.id = ? AND r.status = 'open' AND a.state = 'pending'
        AND a.escalated_by = ?`,
    [id, actor.principal ?? actor.by]
  );
  if (!asked) {
    return setStatus(deps, id, actor, 'closed');
  }
  // Withdrawing counts as no and closes the thread with it.
  await deps.approvals.cancel(asked.ref, actor);

  return get(deps, id);
};

/**
 * Reopens a closed request, so the orchestrator picks it up again.
 *
 * @param {RequestDeps} deps - The store, transactor and clock
 * @param {string} id - The request id
 * @param {Actor} actor - Who reopened it
 * @returns {Promise<HumanRequest>} The reopened request
 */
const reopen = (deps, id, actor) => setStatus(deps, id, actor, 'open');

/**
 * Requests are messages for the orchestrator (from humans over chat or the
 * web, or from agents over MCP) and their replies.
 *
 * @param {RequestDeps} deps - The store, transactor and clock
 * @returns {BoundOperations<{ post: typeof post, escalate: typeof escalate,
 * handOff: typeof handOff, recordWake: typeof recordWake, countBehind: typeof
 * countBehind, countGroups: typeof countGroups, closeObsolete: typeof
 * closeObsolete, answerBacklog: typeof answerBacklog, countStale: typeof
 * countStale, checkStale: typeof checkStale, restoreOwed: typeof restoreOwed,
 * owedInChat: typeof owedInChat, get: typeof get, list: typeof list, count:
 * typeof countMatching, listOpen: typeof listOpen, reply: typeof reply, close:
 * typeof close, reopen: typeof reopen, markRepliesSeen: typeof markRepliesSeen,
 * mine: typeof mine, unanswered: typeof unanswered, notices: typeof notices,
 * undeliveredReplies: typeof undeliveredReplies, markDelivered: typeof
 * markDelivered, countOpen: typeof countOpen }>} The request and reply
 * operations.
 */
export const createRequestsService = deps =>
  bindOperations(deps, {
    post,
    escalate,
    handOff,
    recordWake,
    countBehind,
    countGroups,
    closeObsolete,
    answerBacklog,
    countStale,
    checkStale,
    restoreOwed,
    owedInChat,
    get,
    list,
    count: countMatching,
    listOpen,
    reply,
    close,
    reopen,
    markRepliesSeen,
    mine,
    unanswered,
    notices,
    undeliveredReplies,
    markDelivered,
    countOpen,
  });
