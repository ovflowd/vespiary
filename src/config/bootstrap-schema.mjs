import { z } from 'zod';

import { STORE_DRIVERS } from '#store/constants.mjs';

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
    nodeName: z.string().min(1).max(64).optional(),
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
    agentSocket: z.string().min(1).default('/run/vespiary-agent/launch.sock'),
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
    })
    .prefault({}),
  cluster: clusterSchema,
  executor: executorSchema,
  masterKey: z
    .union([
      z.strictObject({ file: z.string().min(1) }),
      z.strictObject({ env: z.string().regex(/^[A-Z_][A-Z0-9_]*$/) }),
    ])
    .optional(),
  seed: seedSchema,
});
