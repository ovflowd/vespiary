import { z } from 'zod';

import { channelSchema } from '#config/sections/messaging.mjs';

import { WEB_MESSAGE_CHARS, WEB_MESSAGE_FILES } from '../constants.mjs';

const secretKey = z.string().regex(/^[A-Za-z][A-Za-z0-9_]*$/);
const pairingFormat = z.enum(['raw', 'svg', 'terminal']).default('raw');

export const channelParams = z.strictObject({ id: z.string().min(1).max(64) });

export const createBody = channelSchema.extend({
  id: channelSchema.shape.id.optional(),
});

export const patchBody = z.strictObject({
  label: z.string().max(120).optional(),
  enabled: z.boolean().optional(),
  group: z.string().min(1).nullable().optional(),
  groupMessages: channelSchema.shape.groupMessages,
  progress: z.boolean().optional(),
  commands: z.boolean().optional(),
  dm: z.boolean().optional(),
  secrets: z.record(secretKey, z.string().min(1).nullable()).optional(),
  options: z.record(z.string(), z.unknown()).optional(),
});

export const qrQuery = z.strictObject({ format: pairingFormat });

export const pairBody = z.strictObject({
  phone: z
    .string()
    .regex(/^\+?[\d\s()-]{7,24}$/)
    .nullable()
    .optional(),
  format: pairingFormat,
});

export const testBody = z.strictObject({
  text: z.string().trim().min(1).max(2000).optional(),
});

export const groupBody = z.strictObject({
  group: z.string().trim().min(1).max(300).nullable(),
});

export const webMessagesQuery = z
  .strictObject({
    before: z.coerce.number().int().positive().optional(),
    after: z.coerce.number().int().min(0).optional(),
    limit: z.coerce.number().int().min(1).max(200).optional(),
  })
  .refine(
    q => q.before === undefined || q.after === undefined,
    'pass before or after, not both'
  );

export const webMessageBody = z.strictObject({
  text: z.string().max(WEB_MESSAGE_CHARS).default(''),
  uploads: z
    .array(z.string().min(1).max(64))
    .max(WEB_MESSAGE_FILES)
    .default([]),
});

export const webReadBody = z.strictObject({
  messageId: z.number().int().min(0),
});

export const webUploadParams = z.strictObject({
  id: z.string().min(1).max(64),
});
