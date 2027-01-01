import { ADAPTER_VERSION } from './constants.mjs';

/**
 * @param {{ adapterFallback?: string } | null} status - How a job's run ended
 * @returns {{ acp?: { version: string, fallback: string } }} What the job
 * keeps when the bridge ran the CLI instead
 */
export const adapterFallback = status =>
  status?.adapterFallback
    ? { acp: { version: ADAPTER_VERSION, fallback: status.adapterFallback } }
    : {};
