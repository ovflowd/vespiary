import type { Auth } from '#api/types.d.ts';

import type { TOKEN_PERMISSIONS, TOKEN_ROLES } from './constants.mjs';
import type { Job, Person } from './models.d.ts';

export type TokenRole = (typeof TOKEN_ROLES)[number];
export type TokenPermission = (typeof TOKEN_PERMISSIONS)[number];

/** A live token as its caller is let in. */
export interface TokenIdentity {
  id: string;
  label: string;
  role: TokenRole;
  scope: string | null;
  expiresAt: number | null;
  /** Who made a token with a role of its own. */
  ownerId?: string;
  /** When it was turned from a role token into its person's. */
  convertedAt?: number;
  /** Whom it acts as, with their rights at this moment. */
  person?: Person;
  /** What it may do of what its person may. */
  permissions?: TokenPermission[];
}

export interface ApiToken {
  /** Included when listing tokens scoped to an existing job. */
  job?: Pick<Job, 'id' | 'title' | 'state'>;
  /** Included when listing: the person's name, `cli`, or null when unknown. */
  createdBy?: string | null;
  /** Included when listing: whose it is, or who made one with a role. */
  person?: Pick<Person, 'id' | 'name'>;
  id: string;
  label: string;
  /** Null for one that acts as its person. */
  role: TokenRole | null;
  /** What it may do of what its person may; null for one with a role. */
  permissions: TokenPermission[] | null;
  /** For example `job:<id>` for per-job agent tokens. */
  scope: string | null;
  createdAt: number;
  lastUsedAt: number | null;
  expiresAt: number | null;
  revoked: boolean;
  /** True for one with a role that no longer works. */
  retired?: boolean;
  /** Included when listing one that can be converted: what it may get at most. */
  convertibleTo?: TokenPermission[];
}

/** What a token did, and from where, since the last time it was saved. */
export interface SourceSeen {
  /** Who the guard takes the caller for (`subjectOf`). */
  subject: string;
  address: string;
  client: string;
  /** With a forwarding header from a hop that is not trusted. */
  relayed: boolean;
  firstSeen: number;
  lastSeen: number;
  count: number;
}

/** A kind of request, or one the guard would have held. */
export type ActivityKind =
  | 'read'
  | 'change'
  | 'sensitive'
  | 'refused'
  | 'would-hold';

export interface ActivityCount {
  subject: string;
  /** The start of the hour, in ms. */
  hour: number;
  kind: ActivityKind;
  count: number;
}

/** Where a token was used from, and what it did in the last 30 days. */
export interface TokenUse {
  sources: {
    address: string;
    client: string;
    firstSeen: number;
    lastSeen: number;
    count: number;
    relayed?: boolean;
    allowedBy?: string;
  }[];
  activity: {
    read: number;
    change: number;
    sensitive: number;
    refused: number;
    wouldHold: number;
  };
}

/** A rule of the guard. */
export type GuardRule = 'guard' | 'new-address' | 'new-token' | 'burst';

/** A token's request while it is under way. */
export interface TokenVisit {
  subject: string;
  tokenId: string;
  /** `token:<label>`. */
  actor: string;
  address: string;
  client: string;
  kind: 'read' | 'change';
  /** The lines of the sensitive actions it took. */
  lines: Set<string>;
  refused: boolean;
  wouldHold: boolean;
  left: boolean;
}

/** An action a rule would have held. */
export interface GuardReport {
  subject: string;
  tokenId: string;
  actor: string;
  address: string;
  client: string;
  rule: GuardRule;
  line: string;
  at: number;
}

export interface TokenGuardService {
  arrive(
    auth: Auth,
    from: {
      address?: string;
      client?: string;
      relayed?: boolean;
      kind: 'read' | 'change';
    }
  ): TokenVisit;
  within(visit: TokenVisit, next: () => void): void;
  leave(visit: TokenVisit, status: number): void;
  mark(kind: 'change' | 'refused'): void;
  sensitive(
    auth: Auth,
    action: { line: string; weakensGuard?: boolean }
  ): Promise<void>;
  flush(): Promise<void>;
  usedFrom(): Promise<Map<string, TokenUse>>;
  prune(): Promise<void>;
}
