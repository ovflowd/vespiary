import { z } from 'zod';

import {
  CONFIRM_DEFAULTS,
  FILE_LIMITS,
  FILE_MODES,
  MAX_FILE_BYTES,
} from '#cluster/files/constants.mjs';
import { NODE_NAME_MAX } from '#core/node-name.mjs';
import { DEFAULT_AGENT_SOCKET } from '#executor/constants.mjs';
import { SQLITE_SYNCHRONOUS, STORE_DRIVERS } from '#store/constants.mjs';

import {
  CLUSTER_MODES,
  CLUSTER_TRANSPORTS,
  LOG_LEVELS,
  NODE_CAPABILITIES,
} from './constants.mjs';
import { httpUrl } from './fields.mjs';

const seedRecords = z.array(z.record(z.string(), z.unknown())).default([]);

const seedSchema = z
  .strictObject({
    settings: z.record(z.string(), z.unknown()).default({}),
    projects: seedRecords,
    people: seedRecords,
    accounts: seedRecords,
  })
  .prefault({});

const listenSchema = z
  .strictObject({
    host: z.string().min(1).default('127.0.0.1'),
    port: z.number().int().min(0).max(65_535).default(7700),
    trustProxy: z
      .union([z.boolean(), z.string(), z.array(z.string())])
      .default(false),
  })
  .prefault({});

const clusterSchema = z
  .strictObject({
    mode: z.enum(CLUSTER_MODES).default('standalone'),
    nodeName: z.string().min(1).max(NODE_NAME_MAX).optional(),
    primaryUrl: httpUrl.nullable().default(null),
    nodeToken: z.string().min(1).nullable().default(null),
    transport: z.enum(CLUSTER_TRANSPORTS).default('tunnel'),
    labels: z.array(z.string().min(1)).default([]),
    capacity: z.number().int().min(0).nullable().default(null),
    // GPU jobs at once: they share the node's GPUs, which Docker does not
    // split between containers.
    gpuCapacity: z.number().int().min(0).default(1),
    // What the node starts with when it first registers; the store keeps
    // the set from then on, so a change an admin makes survives restarts.
    // Null means `agents` where the platform runs them.
    capabilities: z
      .array(z.enum(NODE_CAPABILITIES))
      .max(NODE_CAPABILITIES.length)
      .nullable()
      .default(null),
  })
  .prefault({});

const executorSchema = z
  .strictObject({
    // Jobs run as this user through the agent launcher socket
    // (deploy/systemd/vespiary-agent.socket), so they cannot read master.key,
    // the database or the admin socket. Only here, never a runtime setting: an
    // admin token must not be able to point it at root.
    agentUser: z
      .string()
      .regex(/^[a-z_][a-z0-9_-]*\$?$/i)
      .max(32)
      .nullable()
      .default(null),
    agentSocket: z.string().min(1).default(DEFAULT_AGENT_SOCKET),
  })
  .prefault({});

const byteLimit = z.number().int().min(1).max(MAX_FILE_BYTES);

// The node's own ceiling for file sharing: only this file says what the node
// shares, so a primary or the orchestrator can narrow it but never widen it.
const filesSchema = z
  .strictObject({
    roots: z
      .array(
        z.strictObject({
          name: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,31}$/i),
          path: z.string().min(1).max(1024),
          mode: z.enum(FILE_MODES),
          maxFileBytes: byteLimit.optional(),
        })
      )
      .max(32)
      .refine(
        roots => new Set(roots.map(root => root.name)).size === roots.length,
        'root names must be unique'
      )
      .default([]),
    deny: z.array(z.string().min(1).max(200)).max(200).default([]),
    limits: z
      .strictObject({
        maxFileBytes: byteLimit.default(FILE_LIMITS.maxFileBytes),
        maxBytesPerDay: z
          .number()
          .int()
          .min(1)
          .default(FILE_LIMITS.maxBytesPerDay),
        inboxQuotaBytes: z
          .number()
          .int()
          .min(1)
          .default(FILE_LIMITS.inboxQuotaBytes),
      })
      .prefault({}),
    confirm: z
      .strictObject({
        drops: z.boolean().default(CONFIRM_DEFAULTS.drops),
        fetches: z.boolean().default(CONFIRM_DEFAULTS.fetches),
      })
      .prefault({}),
  })
  .prefault({});

export const bootstrapFileSchema = z.strictObject({
  home: z.string().min(1).optional(),
  listen: listenSchema,
  socket: z.string().min(1).optional(),
  logLevel: z.enum(LOG_LEVELS).default('info'),
  store: z
    .strictObject({
      driver: z.enum(STORE_DRIVERS).optional(),
      url: z.string().min(1).nullable().default(null),
      // SQLite only. On a slow disk, FULL's fsync per commit blocks the event
      // loop and a satellite misses its tunnel pings.
      synchronous: z.enum(SQLITE_SYNCHRONOUS).default('FULL'),
      // Whether the dashboard's pages may be answered from memory.
      cache: z.boolean().default(true),
    })
    .prefault({}),
  cluster: clusterSchema,
  executor: executorSchema,
  files: filesSchema,
  masterKey: z
    .union([
      z.strictObject({ file: z.string().min(1) }),
      z.strictObject({ env: z.string().regex(/^[A-Z_][A-Z0-9_]*$/) }),
    ])
    .optional(),
  seed: seedSchema,
});
