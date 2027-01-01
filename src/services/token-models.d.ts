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
  /** The switches of a narrowed token; its list is then empty, or `owner`. */
  access?: string[];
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
  /** The switches of a narrowed token; null for any other. */
  access: string[] | null;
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
  /** For a token whose use from a new address a person is told of. */
  news?: { label: string; personId?: string };
}

/** A token used from an address it had not been seen at. */
export interface NewAddress {
  subject: string;
  label: string;
  personId?: string;
  address: string;
  client: string;
  at: number;
}

/** A request the guard refused. */
export interface TokenHold {
  address: string;
  client: string;
  line: string;
  rules: GuardRule[];
  /** What was tried, as the refusal of a person would say it. */
  tried: string;
  at: number;
}

/** An action a token is about to take, as the guard judges it. */
export interface GuardAction {
  line: string;
  /** Whether it turns the confirmation gate off. */
  weakensGuard?: boolean;
  sentence?: string;
  /**
   * For a route whose action was not worked out: asked only once a rule would
   * refuse it, null for a request that does nothing on the list.
   */
  precise?: () => Promise<GuardAction | null> | GuardAction | null;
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
  /** What was refused lately and not allowed since, latest first. */
  held: TokenHold[];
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
  /** What the rules let through, so one request is judged once. */
  passed: Set<string>;
  label: string;
  personId?: string;
  refused: boolean;
  wouldHold: boolean;
  left: boolean;
}

/** What the guard keeps in memory. */
export interface GuardState {
  /** Not yet saved, by subject and address. */
  sources: Map<string, Map<string, SourceSeen>>;
  /** Not yet saved. */
  activity: Map<string, ActivityCount>;
  /** Not yet saved. */
  reports: GuardReport[];
  /** Of each subject, what was reported lately and when. */
  reported: Map<string, Map<string, number>>;
  /** When a subject's latest sensitive and refused requests ended. */
  strain: Map<string, number[]>;
  /**
   * Of a subject held for too many, when the first of them was and until when.
   */
  bursts: Map<string, { since: number; until: number }>;
  /** Refused and not yet saved, the latest by token, address and line. */
  holds: Map<
    string,
    TokenHold & { subject: string; label: string; personId?: string }
  >;
  /** Cleaned names, by what was sent. */
  clients: Map<string, string>;
  /** The save under way. */
  saving: Promise<unknown>;
  /** Saves without being waited for. */
  flushNow(): Promise<void>;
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
  /** Whether it was refused, not only noted. */
  held: boolean;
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
  sensitive(auth: Auth, action: GuardAction): Promise<void>;
  allow(given: { tokenId: string; address: string; by: string }): Promise<void>;
  reportsUntil(): Promise<number | null>;
  signedIn(scope: string, personId?: string | null): Promise<void>;
  signedOut(scope: string, personId?: string | null): Promise<void>;
  flush(): Promise<void>;
  usedFrom(): Promise<Map<string, TokenUse>>;
  prune(): Promise<void>;
}
