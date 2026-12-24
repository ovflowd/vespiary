import { z } from 'zod';

import { accountProviderId } from '#config/fields.mjs';
import { label, weight } from '#services/account-schemas.mjs';

import {
  ACCOUNT_ID_PATTERN,
  LOGIN_URL_MAX_LENGTH,
  MAX_NODE_LOGINS,
} from './constants.mjs';

/**
 * The op with which a primary signs one of its accounts in on a node. The
 * primary picks the sign-in's id and each code's, so a call sent again after
 * a dropped tunnel gets the running sign-in, never a second one.
 */
export const LOGIN_OPS = /** @type {const} */ (['account.login']);

const session = z.string().regex(/^login_[\w-]{16,64}$/, 'not a sign-in id');

const accountId = z
  .string()
  .max(64)
  .regex(ACCOUNT_ID_PATTERN, 'not an account id');

/**
 * Which primary speaks of its accounts. Its address can change and its members
 * have a node id each, so it has an id of its own (`secrets.primaryId`).
 */
const primary = z.string().regex(/^[\w-]{22,64}$/, 'not a primary id');

const terms = z.object({
  version: z.string().min(1).max(64),
  person: z.string().max(200),
  at: z.number().int().min(0),
});

const start = z.strictObject({
  action: z.literal('start'),
  primary,
  session,
  // Tells callers of the primary apart without saying who they are.
  owner: z.string().regex(/^[a-f0-9]{64}$/, 'not an owner key'),
  method: z.string().min(1).max(64),
  account: z.strictObject({
    id: accountId,
    provider: accountProviderId,
    label,
    weight,
  }),
  terms: terms.strict(),
});

const read = z.strictObject({ action: z.literal('read'), session });

const code = z.strictObject({
  action: z.literal('code'),
  session,
  codeId: z.string().regex(/^[\w-]{16,64}$/, 'not a code id'),
  code: z.string().min(1).max(4096),
});

const cancel = z
  .strictObject({
    action: z.literal('cancel'),
    session: session.optional(),
    accountId: accountId.optional(),
    primary: primary.optional(),
  })
  .refine(
    params =>
      (params.session === undefined) !== (params.accountId === undefined) &&
      (params.accountId === undefined) === (params.primary === undefined),
    'pass session, or accountId and primary'
  );

/** The parameters of the op, checked on the node before it acts. */
export const LOGIN_OP_PARAMS = Object.freeze({
  'account.login': z.discriminatedUnion('action', [start, read, code, cancel]),
});

/**
 * What the op answers, checked on the primary before anyone sees it. The
 * primary knows everything else about the sign-in itself, so a node has no
 * say in it, and nothing here can carry a login.
 */
export const LOGIN_OP_RESULTS = Object.freeze({
  'account.login': z.strictObject({
    state: z.enum([
      'starting',
      'waiting_for_user',
      'waiting_for_code',
      'verifying',
      'done',
      'failed',
      'expired',
      'cancelled',
    ]),
    url: z.string().max(LOGIN_URL_MAX_LENGTH).nullable(),
    userCode: z.string().max(64).nullable(),
    detail: z.string().max(1000).nullable(),
  }),
});

/**
 * What a node's heartbeat says of the accounts it has from its primary, under
 * `stats.logins`. The primary reads the ids only.
 */
export const loginsReport = z
  .array(z.object({ id: accountId }))
  .max(MAX_NODE_LOGINS);

const accountAnswer = z.union([
  z.object({
    label,
    weight,
    enabled: z.boolean(),
    terms: terms.nullable(),
  }),
  z.literal('deleted'),
  z.null(),
]);

/**
 * What a heartbeat's answer says of those accounts: how the primary has one,
 * that it deleted it, or null when it does not know it. Read on the node, where
 * more fields from a newer primary are left out, and an account it cannot read
 * is `unreadable`, so that the others still follow.
 */
export const accountsAnswer = z.object({
  primary,
  byId: z.record(
    z.string(),
    z.unknown().transform(said => {
      const { success, data } = accountAnswer.safeParse(said);

      return success ? data : /** @type {const} */ ('unreadable');
    })
  ),
});
