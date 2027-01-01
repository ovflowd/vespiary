import { z } from 'zod';

import { createSchema as personCreate } from '#services/people-schemas.mjs';

/** Public ceremony endpoints: generous for a human, tight for a script. */
export const PUBLIC_LIMIT = { rateLimit: { max: 30, timeWindow: '1 minute' } };

/** Endpoints that check a secret code. */
export const SECRET_LIMIT = { rateLimit: { max: 10, timeWindow: '1 minute' } };

export const CEREMONY_TIMEOUT_MS = 120_000;

/** The AAGUID authenticators report when they do not identify themselves. */
export const EMPTY_AAGUID = '00000000-0000-0000-0000-000000000000';

const label = z.string().trim().min(1).max(100);

const code = z.string().trim().min(1).max(200);

export const codeBody = z.strictObject({ code });

const credentialJson = z.looseObject({
  id: z.string().min(1).max(1024),
  rawId: z.string().min(1).max(1024),
  type: z.literal('public-key'),
  response: z.looseObject({ clientDataJSON: z.string().min(1).max(16_384) }),
  clientExtensionResults: z.record(z.string(), z.unknown()).default({}),
});

/** An existing person, by id, name or alias. */
const personRef = z.string().trim().min(1).max(200);

/**
 * The owner the first passkey makes: a name. `identities` is read only to say
 * why one is refused.
 */
const newOwner = personCreate.pick({ name: true, identities: true });

/** A person an invite adds: a name, and roles (`member` unless given). */
const newInvitee = personCreate.pick({ name: true, roles: true });

export const registerOptionsBody = z.strictObject({
  label: label.optional(),
  setupCode: code.optional(),
  invite: code.optional(),
  person: z.union([personRef, newOwner]).optional(),
});

export const ceremonyBody = z.strictObject({
  ceremonyId: z.string().min(1).max(200),
  response: credentialJson,
});

/** Confirms in the caller's session instead of starting another. */
const confirm = z.boolean().default(false);

export const loginOptionsBody = z.strictObject({ confirm });

export const loginVerifyBody = ceremonyBody.extend({ confirm });

export const sessionParams = z.strictObject({
  id: z.string().regex(/^[0-9a-f]{64}$/, 'a session id'),
});

export const passkeyParams = z.strictObject({
  id: z.string().min(1).max(1024),
});

export const inviteParams = z.strictObject({
  id: z.string().regex(/^[0-9a-f]{16}$/),
});

export const inviteBody = z.strictObject({
  person: z.union([personRef, newInvitee]),
  label: label.optional(),
  ttlHours: z.number().int().min(1).max(720).default(24),
});

export const passkeyUpdateBody = z
  .strictObject({ label: label.optional(), person: personRef.optional() })
  .refine(body => body.label !== undefined || body.person !== undefined, {
    message: 'give a new label or person',
  });
