import type { infer as Infer } from 'zod';

import type {
  authKind,
  capability,
  hostKind,
  level,
  selection,
} from './catalogue.mjs';

export type HostKind = Infer<typeof hostKind>;
export type AuthKind = Infer<typeof authKind>;
export type Capability = Infer<typeof capability>;
export type Level = Infer<typeof level>;
export type Selection = Infer<typeof selection>;

export interface HostTarget {
  kind: HostKind;
  baseUrl: string;
}

export interface Grant {
  capability: Capability;
  access: Level;
  status: 'granted' | 'missing' | 'unverified';
  source: 'reported' | 'probe';
  readVerified?: boolean;
}

export interface Inspection {
  login: string;
  scopes: string[] | null;
  expiresAt: number | null;
  verifiedAt: number;
  repositories: number | null;
  organizations: number | null;
  grants: Grant[];
}

export interface Connection {
  /** Preserve CLI eligibility for pre-existing accounts with an inspection report. */
  legacyTools?: boolean;
  /** CI selection before the App's in-place opt-in. Null means no CI selection. */
  ciBeforeWrite?: 'read' | null;
  baseUrl: string;
  auth: AuthKind;
  selection: Selection;
  inspection: Inspection;
  needs: Selection;
  requestedAt: number | null;
}
