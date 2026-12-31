/** @import { Row } from '#store/types.d.ts' */
/** @import { Actor, RequestDeps } from './types.d.ts' */

/**
 * The delivery time of a reply that goes to no chat: not null, so that no
 * relay picks it up, and not a time, so that nothing shows it as delivered.
 */
export const NEVER_SENT = 0;

/** Where a person writes a request themself: a token or an agent posts neither. */
const WRITTEN_BY_PERSON = new Set(['chat', 'web']);

/** What the orchestrator is told when it has not heard the requester yet. */
export const MISSED =
  'the requester wrote again: read it with list_requests or get_replies, answer that too, then send this again';

/**
 * Whether a person writes again on what they asked themself, which is their
 * next message and no answer. On what a program posted in their name, their
 * reply answers it.
 *
 * @param {Row} row - The request
 * @param {Partial<Actor>} actor - Who replies
 * @returns {boolean} True for the requester themself
 */
export const isFollowUp = (row, { personId }) =>
  row.kind !== 'approval' &&
  WRITTEN_BY_PERSON.has(String(row.source)) &&
  Boolean(row.person_id) &&
  personId === row.person_id;

/**
 * Whether the requester wrote again and the orchestrator was not told, so an
 * answer or a close would drop those words. Call it under the request's lock.
 * Saying so tells it, and its next try goes through.
 *
 * @param {Pick<RequestDeps, 'store' | 'clock'>} deps - Replies and time
 * @param {Row | null | undefined} row - The locked request, when there is one
 * @param {Partial<Actor> & { agentOnly?: boolean }} actor - Who answers
 * @returns {Promise<boolean>} True to refuse, once
 */
export const missedFollowUp = async (
  { store, clock },
  row,
  { agentOnly, personId }
) => {
  const untold =
    row?.status === 'open' &&
    row.waiting_on === 'agent' &&
    row.wake_at === null;
  if (!agentOnly || personId || !untold) {
    return false;
  }
  const newest = await store.get(
    `SELECT 1 FROM replies WHERE request_id = ? AND delivered_at = ?
      AND at >= (SELECT MAX(at) FROM replies WHERE request_id = ?)`,
    [row.id, NEVER_SENT, row.id]
  );
  if (!newest) {
    return false;
  }
  await store.run('UPDATE requests SET wake_at = ? WHERE id = ?', [
    clock.now(),
    row.id,
  ]);

  return true;
};

/**
 * When a reply was made: never before the one it follows, so that the newest is
 * the last one written also where clocks differ. Call it under the request's
 * lock.
 *
 * @param {Pick<RequestDeps, 'store' | 'clock'>} deps - Replies and time
 * @param {string} id - The request
 * @returns {Promise<number>} The time to store
 */
export const replyTime = async ({ store, clock }, id) => {
  const latest = await store.get(
    'SELECT MAX(at) AS at FROM replies WHERE request_id = ?',
    [id]
  );

  return Math.max(clock.now(), Number(latest?.at ?? 0));
};

/**
 * Adds a follow-up to the dashboard conversation the request came from, unless
 * that was deleted. A request from anywhere else has no message there.
 *
 * @param {Partial<Pick<RequestDeps, 'store' | 'webChat'>> & Pick<RequestDeps, 'store'>} deps - Transcript
 * @param {Row} row - The request
 * @param {string} text - What they wrote
 * @returns {Promise<void>}
 */
export const showInChat = async ({ store, webChat }, row, text) => {
  if (!webChat || row.source !== 'chat' || !row.person_id) {
    return;
  }
  const asked = await store.get(
    `SELECT conversation_id FROM web_chat_messages
      WHERE person_id = ? AND request_id = ? AND direction = 'in'
      ORDER BY id DESC LIMIT 1`,
    [row.person_id, row.id]
  );
  if (!asked) {
    return;
  }
  const chats = await webChat.conversations(row.person_id);
  if (!chats.some(chat => chat.id === asked.conversation_id)) {
    return;
  }
  await webChat.append({
    personId: row.person_id,
    conversationId: String(asked.conversation_id),
    requestId: row.id,
    direction: 'in',
    kind: 'text',
    text,
  });
};
