/**
 * Which orchestrator conversations may hold issue text from outside Vespiary.
 * What one read stays in it, also through a compaction, and resuming it brings
 * the text back, so only a conversation that began after the orchestrator's
 * last such read is free of it.
 */

import {
  ORCHESTRATOR_CONVERSATIONS_NAMESPACE,
  OUTSIDE_READS_NAMESPACE,
} from '../constants.mjs';

/** @import { KvService } from '../types.d.ts' */

/**
 * @param {KvService['set']} set - Writes a value
 * @param {string} orchestrator - Who read outside text
 * @param {number} now - When
 * @returns {Promise<void>}
 */
export const noteOutsideRead = (set, orchestrator, now) =>
  set(OUTSIDE_READS_NAMESPACE, orchestrator, now);

/**
 * @param {KvService['set']} set - Writes a value
 * @param {string} orchestrator - Whose conversation takes its calls from now on
 * @param {number | undefined} since - When it began, none if unknown
 * @returns {Promise<void>}
 */
export const noteConversation = (set, orchestrator, since) =>
  set(ORCHESTRATOR_CONVERSATIONS_NAMESPACE, orchestrator, { since });

/**
 * @param {KvService['get']} get - Reads a value
 * @param {string} orchestrator - An orchestrator
 * @returns {Promise<boolean>} Whether it ever read outside text
 */
export const hasReadOutside = async (get, orchestrator) => {
  const readAt = await get(OUTSIDE_READS_NAMESPACE, orchestrator);

  return readAt !== undefined;
};

/**
 * @param {KvService['get']} get - Reads a value
 * @param {string} orchestrator - An orchestrator
 * @param {number | undefined} since - When one of its conversations began
 * @returns {Promise<boolean>} Whether outside text may be in that one
 */
export const mayHoldOutside = async (get, orchestrator, since) => {
  const readAt = await get(OUTSIDE_READS_NAMESPACE, orchestrator);

  // A conversation whose start is not known counts as an old one.
  return readAt !== undefined && !(Number(since) > readAt);
};

/**
 * @param {KvService['get']} get - Reads a value
 * @param {string} orchestrator - An orchestrator
 * @returns {Promise<boolean>} Whether outside text may be in the conversation
 * it has now
 */
export const sessionMayHoldOutside = async (get, orchestrator) => {
  const conversation = await get(
    ORCHESTRATOR_CONVERSATIONS_NAMESPACE,
    orchestrator
  );

  return mayHoldOutside(get, orchestrator, conversation?.since);
};
