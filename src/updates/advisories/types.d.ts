import type { SEVERITIES } from './constants.mjs';

export type Severity = (typeof SEVERITIES)[number];

/** A published advisory that affects the installed version of a component. */
export interface Advisory {
  /** The advisory's id: `GHSA-…`, `UBUNTU-CVE-…`, `DEBIAN-CVE-…`, `CVE-…`. */
  id: string;
  /** Other names of it, CVE and GHSA ids. */
  aliases: string[];
  severity: Severity | null;
  /** The CVSS 3.x base score, when the advisory has a 3.x vector. */
  score: number | null;
  /** The CVSS vector, 3.x or 4.0, as the advisory gives it. */
  cvss: string | null;
  summary: string | null;
  /**
   * The first version with the fix: in the installed one's line, else, for
   * Node.js, in another line (an end-of-life odd line's fix is to move);
   * null when none is fixed yet.
   */
  fixed: string | null;
  /** osv.dev's page of it, or nodejs.org's for a Node.js core advisory. */
  url: string;
}

/** How a node's advisory lookup went. */
export interface AdvisoryStatus {
  /** False while `updates.advisories` is off: nothing was asked. */
  enabled: boolean;
  /** When the oldest of the advisories shown was looked up. */
  checkedAt: number | null;
  /** Why the last lookup failed, while it shows older advisories or none. */
  error: string | null;
}

/** One package version asked about, and where. */
export interface AdvisoryTarget {
  itemId: string;
  /** `osv` for npm, Debian and Ubuntu; `node` for Node.js core. */
  source: 'osv' | 'node';
  /** OSV's ecosystem (`npm`, `Ubuntu:24.04:LTS`); `Node.js` for core. */
  ecosystem: string;
  name: string;
  version: string;
  /** `<source>|<ecosystem>|<name>|<version>`: the cache key. */
  key: string;
}

/** What a node last learned of one target. */
export interface AdvisoryEntry {
  at: number;
  advisories: Advisory[];
  /** Advisory id → OSV's `modified`, to reuse a detail that did not change. */
  modified: Record<string, string>;
  /** Some details could not be read: asked again sooner. */
  partial?: boolean;
  /** Advisory id → failed reads of its details in a row. */
  misses?: Record<string, number>;
}

/** A node's advisory cache. */
export interface AdvisoryCache {
  entries: Record<string, AdvisoryEntry>;
  /** When it last asked anyone, successful or not. */
  lookedUpAt?: number;
  failedAt?: number;
  error?: string | null;
}

/** The ids the overview alert last named for a node. */
export interface AdvisoryAlertState {
  ids: string[];
}
