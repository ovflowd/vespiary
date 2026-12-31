import { z } from 'zod';

import { baseBranch, landPolicy } from './merge-queue.mjs';

const names = z
  .array(z.string().regex(/^[\w.-][\w .-]{0,99}$/))
  .max(64)
  .default([]);
const action = z.enum(['branch', 'pull-request', 'merge-queue']);
const path = z
  .string()
  .min(1)
  .max(512)
  .regex(/^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[^\0]+$/);
const rule = z.strictObject({
  kind: z.enum(['agent', 'review']).optional(),
  label: z.string().min(1).optional(),
  minFiles: z.int().nonnegative().optional(),
  minLines: z.int().nonnegative().optional(),
  approved: z.boolean().optional(),
  target: baseBranch.optional(),
  requester: z.enum(['owner', 'agent']).optional(),
  path: path.optional(),
  action,
  human: z.boolean().optional(),
});
const command = landPolicy.shape.checks.unwrap().element;
const hook = z.strictObject({
  command,
  network: z.boolean().optional(),
  timeoutSeconds: z.int().min(1).max(3600).default(300),
  cwd: path.default('.'),
  failure: z.enum(['block', 'warn']).default('block'),
});
const hooks = z.array(hook).max(32).default([]);
/** A host name or IPv4 address as a URL names it, without port or wildcard. */
const host = z
  .string()
  .max(253)
  .regex(/^[a-zA-Z0-9_](?:[a-zA-Z0-9_.-]*[a-zA-Z0-9_])?$/);
export const policyFields = z.strictObject({
  deleteMerged: z.boolean().default(true),
  ownershipMaxAgeMinutes: z.int().min(31).max(1440).default(60),
  retentionDays: z.int().min(0).max(3650).default(2),
  delivery: z.enum([...action.options, 'rules']).default('branch'),
  rules: z.array(rule).max(128).default([]),
  fallback: action.default('branch'),
  pullRequest: z
    .strictObject({
      base: baseBranch.optional(),
      draft: z.boolean().default(false),
      template: z
        .string()
        .max(8000)
        .default('{why}\n\n{job}\n\n{reviews}\n\n{trailers}'),
      labels: names,
      reviewers: names,
      assignees: names,
      requiredReviewers: z
        .array(z.strictObject({ path, reviewers: names }))
        .max(128)
        .default([]),
      autoMerge: z.boolean().default(false),
    })
    .prefault({}),
  landing: landPolicy
    .pick({
      baseBranches: true,
      approvalHours: true,
      requireSignature: true,
      checks: true,
      requeueOnMovedBase: true,
      maxRetries: true,
    })
    .extend({
      approvalMode: z.enum(['per-entry', 'standing']).default('per-entry'),
      mergeMethod: z
        .enum(['ff-only', 'rebase', 'squash', 'merge', 'keep'])
        .default('squash'),
      message: z.enum(['job', 'file', 'pr']).default('file'),
    })
    .prefault({}),
  prePush: hooks,
  preMerge: hooks,
  postMerge: hooks,
  repoPrePush: z.boolean().default(false),
  hookNetwork: z.enum(['none', 'allowlist', 'all']).default('none'),
  hookHosts: z.array(host).max(64).default([]),
});
export const gitPolicySchema = policyFields.prefault({});
export const projectPolicy = policyFields.partial();
