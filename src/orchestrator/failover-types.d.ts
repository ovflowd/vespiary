import type { Settings } from '#config/types.d.ts';

import type { SessionMode } from './types.d.ts';

/** A fallback provider, and how it runs. */
export interface Alternate {
  provider: Settings['orchestrator']['provider'];
  /** Its account id. */
  account: string;
  mode: SessionMode;
}

/** Why a provider cannot go on. */
export interface Outage {
  reason: string;
  /** Leave it alone for a while: it failed or hit a limit, until then if known. */
  until?: number;
  /** Its accounts look fine, so only another try can tell. */
  failing?: boolean;
}

/** Where an orchestrator runs during an outage of its provider. */
export interface ProviderRoute {
  /** Null on the configured provider. */
  alternate: Alternate | null;
  /** When it moved there. */
  since: number;
  /** Why, for people. */
  reason?: string;
  /** The last fallback ended and nothing could take over yet. */
  stranded?: boolean;
  /** When the provider that runs now stopped working. */
  downSince?: number;
  /**
   * Providers not to try before a time, how often each failed lately, and when
   * the limit of its CLI's own login resets, which no account keeps.
   */
  holds: Record<string, { until: number; reset: number; count: number }>;
}
