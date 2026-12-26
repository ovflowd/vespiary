import type { PersonPermissions } from '#services/types.d.ts';

/** Identity and current grants used by feature permission checks. */
export interface Principal {
  /** Currently assigned roles. */
  roles: readonly string[];
  /** Personal grants, when set. */
  permissions?: PersonPermissions | null;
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
