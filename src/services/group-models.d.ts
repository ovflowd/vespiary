import type { Permission, PersonAction } from './models.d.ts';

/** One group somebody is in, and for which projects. */
export interface Membership {
  /** The group's id; null for a list of actions from before groups. */
  group: string | null;
  name: string | null;
  permissions: Permission[];
  /** By id; those from before groups by id or name. Null for every project. */
  projects: string[] | null;
  /**
   * What to call `projects` when showing them, on people as they are listed.
   * A deleted one keeps its id. Rights never go by it.
   */
  projectNames?: string[];
  /** False for a narrowed token without the switch for server approvals. */
  server?: boolean;
}

/** A name and what it allows; memberships say for whom and where. */
export interface Group {
  id: string;
  name: string;
  /** Always there, the same everywhere, and not to be changed. */
  builtIn: boolean;
  /** A group an owner made holds person actions only. */
  permissions: Permission[];
  createdAt: number | null;
  updatedAt: number | null;
}
