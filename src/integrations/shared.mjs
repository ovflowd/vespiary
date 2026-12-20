import { createHash } from 'node:crypto';

import { isVespiaryError, VespiaryError } from '#core/errors.mjs';
import { collapseWhitespace, truncate } from '#core/text.mjs';

import { DETAIL_MAX } from './constants.mjs';

/**
 * @import {
 *   IntegrationGroup,
 *   IntegrationStatus,
 *   IntegrationUser,
 *   LastTest,
 *   ListedIntegration,
 * } from './types.d.ts'
 */

/**
 * One line of text for a detail: services and hosts can answer with several
 * lines, and the list shows one.
 *
 * @param {string | null | undefined} text - The text
 * @returns {string | null} The line, cut to the detail limit, or null
 */
export const detailLine = text => {
  const line = collapseWhitespace(text ?? '');

  return line ? truncate(line, DETAIL_MAX) : null;
};

/**
 * Joins the parts of a detail that are set.
 *
 * @param {(string | null | undefined | false)[]} parts - The parts
 * @returns {string | null} The parts, ` · ` between them
 */
export const joinDetail = parts =>
  detailLine(parts.filter(Boolean).join(' · '));

/**
 * A short digest of what a test of a record depends on. Kept with the test,
 * so a test of an older credential, address or model, or of a record since
 * made again under the same id, no longer counts. The parts are never
 * plaintext secrets: at most a `secret:<id>` ref or a fingerprint.
 *
 * @param {unknown} parts - What a test depends on, as JSON
 * @returns {string} The stamp
 */
export const stampOf = parts =>
  createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 16);

/**
 * The umbrella's last test of an integration, unless the record changed since:
 * its stamp then differs.
 *
 * @param {ReadonlyMap<string, LastTest>} tests - The last tests, by id
 * @param {string} id - The integration
 * @param {string} stamp - Its stamp now
 * @returns {LastTest | undefined} The test, or undefined
 */
export const currentTest = (tests, id, stamp) => {
  const last = tests.get(id);

  return last?.stamp === stamp ? last : undefined;
};

/**
 * The status the umbrella's last test gives, when there is one.
 *
 * @param {LastTest | undefined} last - The last test
 * @returns {{ status: IntegrationStatus, detail: string | null } | null} The
 * status and why, or null when it was never tested
 */
export const testedStatus = last => {
  if (!last) {
    return null;
  }

  return {
    status: last.ok ? 'ok' : 'failing',
    detail: detailLine(last.detail),
  };
};

/**
 * @typedef {object} IntegrationFields
 * @property {string} [nodeId] - Assigned node
 * @property {IntegrationGroup} group - The group
 * @property {string} ref - Its id in the service that owns it
 * @property {string} kind - What it connects to
 * @property {string} name - Its name
 * @property {IntegrationStatus} status - Whether it works
 * @property {string | null} detail - One line for people
 * @property {string} stamp - What its tests depend on, from `stampOf`
 * @property {IntegrationUser[]} [users] - What depends on it
 * @property {number | null} [checkedAt] - When it was last tested
 * @property {boolean} [hasSecret] - Whether a required credential is stored
 * @property {ListedIntegration['lastErrorClass']} [lastErrorClass] - Account failure category
 * @property {number | null} [cooldownUntil] - When a provider limit resets
 * @property {boolean} [signIn] - Whether it has a sign-in
 * @property {boolean} [removable] - False for what ships with Vespiary
 */

/**
 * An integration in the shape every group shares.
 *
 * @param {IntegrationFields} fields - What the group knows of it
 * @returns {ListedIntegration} The integration
 */
export const integration = fields => {
  const users = fields.users ?? [];

  return {
    id: `${fields.group}:${fields.ref}`,
    ref: fields.ref,
    ...(fields.nodeId ? { nodeId: fields.nodeId } : {}),
    group: fields.group,
    kind: fields.kind,
    name: fields.name,
    status: fields.status,
    detail: detailLine(fields.detail),
    usedBy: users.length,
    users,
    checkedAt: fields.checkedAt ?? null,
    hasSecret: fields.hasSecret,
    lastErrorClass: fields.lastErrorClass,
    cooldownUntil: fields.cooldownUntil,
    signIn: fields.signIn ?? false,
    removable: fields.removable ?? true,
    stamp: fields.stamp,
  };
};

/**
 * The users of one kind among a list.
 *
 * @param {IntegrationUser[]} users - The users
 * @param {string} kind - The kind
 * @returns {IntegrationUser[]} Those of that kind
 */
export const usersOfKind = (users, kind) =>
  users.filter(user => user.kind === kind);

/** Marks an error that says a test cannot run on this node. */
const NOT_HERE = 'not_here';

/**
 * An error for a test only another node can run, such as a chat channel's on
 * a node that does not lead. It is not kept as a failed test.
 *
 * @param {string} message - Where to run it instead
 * @returns {VespiaryError} The error to throw
 */
export const notHere = message =>
  new VespiaryError('E_UNAVAILABLE', message, {
    details: { reason: NOT_HERE },
  });

/**
 * Whether an error came from `notHere`.
 *
 * @param {unknown} error - Anything thrown
 * @returns {boolean} True when the test cannot run on this node
 */
export const isNotHere = error =>
  isVespiaryError(error) &&
  /** @type {{ reason?: unknown } | undefined} */ (error.details)?.reason ===
    NOT_HERE;
