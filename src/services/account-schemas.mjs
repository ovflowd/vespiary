import { z } from 'zod';

import { accountProviderId } from '#config/fields.mjs';
import { accountAuthError } from '#providers/constants.mjs';

import {
  ACCOUNT_LABEL_MAX,
  AUTH_KINDS,
  MAX_ACCOUNT_WEIGHT,
  SECRET_MAX_BYTES,
} from './constants.mjs';

export const label = z.string().trim().min(1).max(ACCOUNT_LABEL_MAX);
const limits = z.record(z.string(), z.unknown());
const secret = z.string().min(1).max(SECRET_MAX_BYTES).nullable().optional();
export const weight = z.number().int().min(0).max(MAX_ACCOUNT_WEIGHT);

export const createSchema = z
  .strictObject({
    provider: accountProviderId,
    label,
    authKind: z.enum(AUTH_KINDS),
    secret,
    enabled: z.boolean().default(true),
    weight: weight.default(1),
    limits: limits.default({}),
  })
  .superRefine((input, ctx) => {
    const message = accountAuthError(input.provider, input.authKind);
    if (message) {
      ctx.addIssue({ code: 'custom', path: ['authKind'], message });
    }
  })
  .refine(input => input.authKind === 'cli_login' || Boolean(input.secret), {
    message: 'api_key and oauth_token accounts need a secret',
    path: ['secret'],
  });

export const updateSchema = z.strictObject({
  label: label.optional(),
  secret,
  enabled: z.boolean().optional(),
  weight: weight.optional(),
  limits: limits.optional(),
});
