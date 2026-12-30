import type { USAGE_GROUPS } from './constants.mjs';

export type UsageGroup = (typeof USAGE_GROUPS)[number];

export interface UsageTotals {
  key: string | null;
  attempts?: number;
  passed?: number;
  durationMs?: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  costUsd: number;
  reportedRecords: number;
  subscriptionRecords: number;
  estimatedCostUsd: number | null;
  records: number;
}

export interface UsageQuery {
  since?: number;
  until?: number;
  jobId?: string;
  /** Only the usage of jobs of these projects, by id: what a person may read. */
  projectIds?: readonly string[] | null;
}
