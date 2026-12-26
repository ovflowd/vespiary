import type { Membership, PersonPermissions } from '#services/types.d.ts';

/**
 * What the rights of somebody are read from. `groups` is what the store
 * resolved; without it, the roles and own permissions from before groups
 * count.
 */
export interface Principal {
  /** Currently assigned roles. */
  roles: readonly string[];
  /** Personal grants, when set. */
  permissions?: PersonPermissions | null;
  /** Groups the store resolved, which count instead of the two above. */
  groups?: readonly Membership[];
  /** Person identifier, required for personal resources. */
  id?: string;
}

/** The resource a feature permission applies to. */
export interface Resource {
  /** Area of the instance affected by the operation. */
  scope: 'system' | 'project' | 'node' | 'integration' | 'person';
  /** Resource identifier when applicable. */
  id?: string;
  /** Name used alongside the identifier for project grants. */
  name?: string;
}

/** Scope and audience constraints for a notification. */
export interface AccessEvent {
  /** Permission recipients must hold. */
  permission: string;
  /** Resource the event concerns. */
  resource: Resource;
  /** Explicit recipients, when the event targets particular people. */
  recipientIds?: readonly string[];
  /** Legacy roles that restrict the audience further. */
  requiredRoles?: readonly string[];
}
