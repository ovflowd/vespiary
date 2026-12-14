import { z } from 'zod';

import { channelSchema } from '#config/sections/messaging.mjs';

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
