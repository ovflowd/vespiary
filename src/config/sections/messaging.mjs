import { z } from 'zod';

import { DAILY_NOTIFICATION_TIME } from '#web/lib/notification-defaults.mjs';

import { PLATFORMS, PRIVATE_ANSWER_KINDS } from '../constants.mjs';
import { httpUrl, positiveInt, secretValue, slug } from '../fields.mjs';

const ATTACHMENT_TYPES = [
  'pdf',
  'png',
  'jpg',
  'webp',
  'txt',
  'md',
  'csv',
  'json',
  'docx',
  'xlsx',
  'ogg',
  'opus',
  'mp3',
  'm4a',
  'wav',
];

export const channelSchema = z.strictObject({
  id: slug,
  platform: z.enum(PLATFORMS),
  enabled: z.boolean().default(true),
  label: z.string().max(120).default(''),
  group: z.string().min(1).nullable().default(null),
  groupMessages: z
    .array(z.enum(['approvals', 'progress', 'alerts', 'brief']))
    .max(4)
    .optional(),
  progress: z.boolean().default(true),
  commands: z.boolean().default(true),
  dm: z.boolean().default(true),
  secrets: z
    .record(z.string().regex(/^[A-Za-z][A-Za-z0-9_]*$/), secretValue)
    .default({}),
  options: z.record(z.string(), z.unknown()).default({}),
});

const channelsSchema = z
  .array(channelSchema)
  .max(32)
  .default([])
  .refine(
    channels =>
      new Set(channels.map(channel => channel.id)).size === channels.length,
    { message: 'channel ids must be unique' }
  );

const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'HH:MM (24 h)');
const frequency = z
  .string()
  .regex(
    /^(?:inherit|immediate|daily|never|(?:[1-9]\d{0,2}|1[0-3]\d{2}|14[0-3]\d|1440)m)$/,
    'Use immediate, 1m to 1440m, daily, never or inherit'
  )
  .optional();

const rules = z.strictObject({
  approvals: frequency,
  questions: frequency,
  errors: frequency,
  warnings: frequency,
  info: frequency,
  finished: frequency,
  failed: frequency,
  progress: frequency,
  usage: frequency,
  brief: frequency,
  messages: frequency,
});

export const notificationSettings = z.strictObject({
  defaults: rules.optional(),
  channels: z
    .record(
      slug,
      z.strictObject({ dm: rules.optional(), group: rules.optional() })
    )
    .optional(),
  quietStart: time.optional(),
  quietEnd: time.optional(),
  reminderMinutes: z.number().int().min(0).max(43200).optional(),
});

export const progressSchema = z
  .strictObject({
    level: z
      .enum(['attention', 'quiet', 'normal', 'verbose'])
      .default('attention'),
    dailyBrief: time.nullable().default(DAILY_NOTIFICATION_TIME),
  })
  .prefault({});

// Stored only while something is left out: older versions cannot read the key.
const privateKinds = z
  .array(z.enum(PRIVATE_ANSWER_KINDS))
  .transform(kinds =>
    PRIVATE_ANSWER_KINDS.every(kind => kinds.includes(kind)) ? undefined : kinds
  )
  .optional();

const approvalsSchema = z
  .strictObject({
    timeoutSec: positiveInt.max(86_400).default(600),
    inDm: z.boolean().default(true),
    inDmKinds: privateKinds,
    reactions: z.boolean().default(true),
  })
  .prefault({});

const attachmentsSchema = z
  .strictObject({
    maxBytes: positiveInt.max(1024 * 1024 * 1024).default(15_728_640),
    types: z
      .array(z.string().regex(/^[a-z0-9]{1,10}$/))
      .default(ATTACHMENT_TYPES),
  })
  .prefault({});

const voiceSchema = z
  .strictObject({
    transcriber: z.enum(['none', 'openai', 'whisperCpp']).default('none'),
    openai: z
      .strictObject({
        model: z.string().min(1).default('whisper-1'),
        baseUrl: httpUrl.nullable().default(null),
        apiKey: secretValue.nullable().default(null),
      })
      .prefault({}),
    whisperCpp: z
      .strictObject({
        binary: z.string().min(1).default('whisper-cli'),
        model: z.string().min(1).nullable().default(null),
      })
      .prefault({}),
  })
  .prefault({});

export const messagingSchema = z
  .strictObject({
    channels: channelsSchema,
    notifications: notificationSettings.optional(),
    progress: progressSchema,
    approvals: approvalsSchema,
    attachments: attachmentsSchema,
    voice: voiceSchema,
    rateLimit: z
      .strictObject({ perHour: positiveInt.max(10_000).default(30) })
      .prefault({}),
    web: z
      .strictObject({
        enabled: z.boolean().default(true),
        retentionDays: positiveInt.max(3650).default(90),
      })
      .prefault({}),
  })
  .prefault({});
