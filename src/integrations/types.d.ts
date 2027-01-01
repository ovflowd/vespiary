import type { HostDeps } from '#git/types.d.ts';
import type { Hub } from '#messaging/hub.mjs';
import type { GithubDeps } from '#runners/github/types.d.ts';
import type { Services } from '#services/types.d.ts';
import type { SourcesDeps, SourceTools } from '#sources/types.d.ts';
import type { ModuleContext } from '#src/types.d.ts';

import type { INTEGRATION_GROUPS, INTEGRATION_STATUSES } from './constants.mjs';

export type IntegrationGroup = (typeof INTEGRATION_GROUPS)[number];
export type IntegrationStatus = (typeof INTEGRATION_STATUSES)[number];

/** Something that depends on an integration and stops its removal. */
export interface IntegrationUser {
  /**
   * `project`, `github-projects`, `profile`, `orchestrator`, `role` or
   * `runner-pool`.
   */
  kind: string;
  id: string;
  name: string;
  /** Whether `--force` can detach it; otherwise it must go first. */
  detachable: boolean;
  /**
   * A project that only falls back to the account as its host's default: it
   * is listed, but its removal goes ahead without it.
   */
  fallback?: boolean;
}

/** One connection to something outside, as every group shows it. */
export interface Integration {
  nodeId?: string;
  /** `<group>:<ref>`. */
  id: string;
  /** The record's id in the service that owns it. */
  ref: string;
  group: IntegrationGroup;
  /** The provider, host type, remote kind, `github-actions` or platform. */
  kind: string;
  name: string;
  status: IntegrationStatus;
  /** One line for people, never a secret. */
  detail: string | null;
  usedBy: number;
  users: IntegrationUser[];
  /** When it was last tested, by its own service or the umbrella. */
  checkedAt: number | null;
  /** Whether `integrations login` has a sign-in for it. */
  signIn: boolean;
  /** Absent for CLI homes and integrations without stored credentials. */
  hasSecret?: boolean;
  lastErrorClass?: import('#services/models.d.ts').AccountFailure | null;
  cooldownUntil?: number | null;
  /** False for what ships with Vespiary, such as a local model runtime. */
  removable: boolean;
}

/** An integration as its group lists it, before the umbrella shows it. */
export interface ListedIntegration extends Integration {
  /**
   * Changes whenever what a test checked changes (its credential, address
   * or model, or the record made again under the same id): a test kept
   * under another stamp no longer counts.
   */
  stamp: string;
}

/** What a test found. */
export interface TestOutcome {
  ok: boolean;
  detail: string;
}

/** A test's outcome as kept for the list. */
export interface LastTest extends TestOutcome {
  at: number;
  /** The integration's stamp when it was tested. */
  stamp: string;
}

/** What tests reach beyond the services: hosts, GitHub and the chat hub. */
export interface TestDeps {
  services: Services;
  home: string;
  now(): number;
  fetch: typeof fetch;
  /** Reaches a local model server, for tests; by default its owner is checked */
  localFetch?: typeof fetch;
  git: HostDeps;
  github: GithubDeps;
  /** The chat hub, on the node that leads; null elsewhere. */
  hub(): Hub | null;
  /** What reaching a file remote takes: its tools and paths. */
  sources(): SourcesDeps;
}

/** What a removal needs beyond the services. */
export interface RemoveOptions {
  force: boolean;
  /** Who removes it, for settings writes. */
  by: string;
}

/** What listing needs besides the services. */
export interface ListContext {
  /** The umbrella's last test of each integration, by id. */
  tests: ReadonlyMap<string, LastTest>;
  now: number;
}

/** One group's integrations over the service that owns them. */
export interface IntegrationAdapter {
  group: IntegrationGroup;
  /** The audit action of a removal, the one the group's own route writes. */
  removeAction: string;
  list(services: Services, context: ListContext): Promise<ListedIntegration[]>;
  test(deps: TestDeps, ref: string): Promise<TestOutcome>;
  /** Detaches the users `--force` may detach. */
  detach(
    services: Services,
    users: IntegrationUser[],
    options: RemoveOptions
  ): Promise<void>;
  remove(
    services: Services,
    ref: string,
    options: RemoveOptions
  ): Promise<void>;
}

/** A kind people can add, and the existing command that adds it. */
export interface IntegrationKind {
  kind: string;
  group: IntegrationGroup;
  label: string;
  /** The command that adds one, `<…>` marking what to fill in. */
  add: string;
  /** The arguments `integrations add <kind>` runs before the rest. */
  argv: string[];
  /** Options added, with their value, when the rest does not give them. */
  defaults: Record<string, string>;
  /** Whether connecting goes through a sign-in. */
  signIn: boolean;
}

export interface IntegrationsModuleOptions {
  /** Reaches git hosts and local model servers (tests pass a fake). */
  fetch?: typeof fetch;
  /** GitHub for runner pools' credential checks. */
  github?: Partial<GithubDeps>;
  /** The messaging module's hub, for channel tests. */
  hub?: () => Hub | null;
  /** sftp, scp and smbclient (tests pass fakes). */
  sourceTools?: SourceTools;
}

export type IntegrationsRouteContext = ModuleContext & { tests: TestDeps };
