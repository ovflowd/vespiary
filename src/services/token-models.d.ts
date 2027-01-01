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
