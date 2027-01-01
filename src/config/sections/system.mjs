import { z } from 'zod';

import { DEFAULT_CONFIRM_MINUTES, MAX_CONFIRM_MINUTES } from '../constants.mjs';
import { httpUrl, origin, positiveInt, timezone } from '../fields.mjs';
import { cpuCores, memorySize } from './capacity.mjs';

export const instanceSchema = z
  .strictObject({
    name: z.string().min(1).max(64).default('vespiary'),
    publicUrl: httpUrl
      .refine(value => {
        const url = URL.parse(value);
        return url !== null && !url.username && !url.password;
      }, 'Public URL must not contain credentials')
      .nullable()
      .default(null),
    timezone: timezone.default('UTC'),
    // Base URL that `#123` in chat messages links to, e.g.
    // https://github.com/org/repo/issues/
    issueBase: z
      .url({ protocol: /^https$/ })
      .nullable()
      .default(null),
    // The OAuth applications people sign in through to link their own account,
    // by host. No default, so that the saved section stays readable by a node
    // that does not know the key until somebody sets it.
    gitLinkApps: z
      .record(
        z.string().regex(/^[a-z0-9][a-z0-9.-]*(:\d{1,5})?$/, 'a host name'),
        z.string().trim().min(1).max(200)
      )
      .optional(),
  })
  .prefault({});

export const dashboardSchema = z
  .strictObject({
    rpId: z
      .string()
      .regex(/^[a-z0-9.-]+$/i, 'a host name such as vespiary.example.com')
      .nullable()
      .default(null),
    rpName: z.string().min(1).max(64).default('Vespiary'),
    origins: z.array(origin).max(16).default([]),
    paneStreamsPerPrincipal: positiveInt.default(3),
    paneStreamsTotal: positiveInt.default(20),
    sessionTtlHours: positiveInt.max(24 * 365).default(168),
    confirmationMinutes: positiveInt
      .max(MAX_CONFIRM_MINUTES)
      .default(DEFAULT_CONFIRM_MINUTES),
  })
  .prefault({});

// Commits made by Vespiary are signed through the commit signer
// (`vespiary signer setup`), which holds the key.
const signingSchema = z
  .strictObject({
    enabled: z.boolean().default(false),
    socket: z
      .string()
      .startsWith('/', 'an absolute path')
      .default('/run/vespiary-signer/sign.sock'),
    publicKey: z
      .string()
      .regex(
        /^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp\d+|sk-ssh-ed25519@openssh\.com) [A-Za-z0-9+/=]+( .*)?$/,
        'an SSH public key line'
      )
      .nullable()
      .default(null),
  })
  .refine(value => !value.enabled || value.publicKey !== null, {
    message:
      'set publicKey (printed by `vespiary signer setup`) before enabling signing',
    path: ['publicKey'],
  })
  .prefault({});

export const limitsSchema = z.strictObject({
  memoryMax: memorySize.nullable().default(null),
  tasksMax: positiveInt.max(4_194_304).default(2048),
  cpuCores: cpuCores.nullish(),
  cpuQuota: z
    .string()
    .regex(/^[1-9]\d{0,5}%$/)
    .nullable()
    .default(null),
});

export const executorSchema = z
  .strictObject({
    limits: limitsSchema.prefault({}),
    launcher: z.enum(['auto', 'systemd', 'detached']).default('auto'),
    gitUser: z
      .strictObject({
        name: z.string().min(1).default('Vespiary'),
        email: z.email().nullable().default(null),
      })
      .prefault({}),
    signing: signingSchema,
  })
  .prefault({});

/**
 * `node:net`'s `isIP`, without Node: the settings stories run this schema in a
 * browser.
 *
 * @param {string} address - Candidate address
 * @returns {0 | 4 | 6} Its IP version, or 0
 */
const ipVersion = address => {
  if (z.ipv4().safeParse(address).success) {
    return 4;
  }
  // Node accepts a zone suffix on IPv6 only. Keep it in the stored rule.
  const unscoped = address.replace(/%[0-9a-z.:-]+$/i, '');
  return z.ipv6().safeParse(unscoped).success ? 6 : 0;
};

/**
 * Validate an exact HTTPS hostname or an IP network for private git hosts.
 * @param {string} entry - Administrator allow-list entry
 * @returns {boolean} Whether the entry is usable
 */
const gitHostRule = entry => {
  const [address = '', width, ...rest] = entry.split('/');
  const ip = ipVersion(address);
  return width === undefined
    ? /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(entry)
    : Boolean(
        ip &&
        !rest.length &&
        /^\d+$/.test(width) &&
        Number(width) <= (ip === 4 ? 32 : 128)
      );
};

export const securitySchema = z
  .strictObject({
    gitHostAllowList: z
      .array(
        z
          .string()
          .trim()
          .toLowerCase()
          .max(253)
          .refine(gitHostRule, 'Use an exact hostname or CIDR')
      )
      .max(128)
      .default([]),
    gate: z
      .strictObject({
        enabled: z.boolean().default(true),
        extraAsk: z.array(z.string().min(1)).default([]),
        extraDeny: z.array(z.string().min(1)).default([]),
      })
      .prefault({}),
  })
  .prefault({});

export const janitorSchema = z
  .strictObject({
    worktreeIdleHours: z
      .array(z.number().positive())
      .min(1)
      .max(8)
      .default([12, 6, 3]),
    logRetentionDays: positiveInt.default(21),
    nodeFilesRetentionDays: positiveInt.default(30),
    eventRetentionDays: positiveInt.default(30),
    eventMaxRows: positiveInt.min(1000).default(200_000),
    sampleRetentionDays: positiveInt.default(7),
    auditRetentionDays: positiveInt.default(365),
    memoryUnusedDays: positiveInt.default(90),
    diskPressurePct: positiveInt.max(99).default(75),
    diskCriticalPct: positiveInt.max(100).default(90),
    minFreeGb: z.number().min(0).default(5),
    docker: z
      .strictObject({
        enabled: z.boolean().default(false),
        buildCacheMaxGb: z.number().positive().default(10),
      })
      .prefault({}),
  })
  .refine(value => value.diskCriticalPct > value.diskPressurePct, {
    message: 'diskCriticalPct must be above diskPressurePct',
    path: ['diskCriticalPct'],
  })
  .prefault({});
