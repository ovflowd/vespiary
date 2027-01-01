import type { z } from 'zod';

import type { FilesConfig } from '#cluster/files/types.d.ts';
import type { Services } from '#services/types.d.ts';

import type { bootstrapFileSchema } from './bootstrap-schema.mjs';
import type {
  CLUSTER_MODES,
  CLUSTER_TRANSPORTS,
  LOG_LEVELS,
  NODE_CAPABILITIES,
} from './constants.mjs';
import type { SECTION_SCHEMAS } from './settings.mjs';

export type SettingsSection = keyof typeof SECTION_SCHEMAS;

export type Settings = {
  [K in SettingsSection]: z.output<(typeof SECTION_SCHEMAS)[K]>;
};

export type ValuePath = (string | number)[];

/** A `VESPIARY_*` variable that overrides one config key. */
export interface EnvOverride {
  name: string;
  path: ValuePath;
  parse?: (value: string, name: string) => unknown;
  /** Apply even when the variable is set to an empty string. */
  allowEmpty?: boolean;
}

export type BootstrapFile = z.output<typeof bootstrapFileSchema>;

export type BootstrapFileInput = z.input<typeof bootstrapFileSchema>;

export interface BootstrapConfig {
  home: string;
  configFile: string;
  configFileFound: boolean;
  listen: {
    host: string;
    port: number;
    trustProxy: boolean | string | string[];
  };
  socket: string;
  logLevel: (typeof LOG_LEVELS)[number];
  /** SQLite: `url` is the database file path. */
  store: {
    driver: 'sqlite' | 'postgres';
    url: string;
    /** SQLite only: `PRAGMA synchronous`. */
    synchronous?: 'FULL' | 'NORMAL';
    /** Whether the dashboard's pages may be answered from memory. */
    cache?: boolean;
  };
  cluster: {
    mode: (typeof CLUSTER_MODES)[number];
    nodeName: string;
    /** A default yields to the name already registered for this node id. */
    nameFromHost: boolean;
    primaryUrl: string | null;
    nodeToken: string | null;
    /** How a satellite reaches its primary (default `tunnel`). */
    transport: (typeof CLUSTER_TRANSPORTS)[number];
    labels: string[];
    capacity: number | null;
    /** GPU jobs at once on this node. */
    gpuCapacity: number;
    /** What the node starts with; null for the default (`agents`). */
    capabilities: (typeof NODE_CAPABILITIES)[number][] | null;
  };
  executor: { agentUser: string | null; agentSocket: string };
  /** What this node shares when it has the `files` capability. */
  files: FilesConfig;
  masterKey: { file: string } | { env: string };
  seed: BootstrapFile['seed'];
}

export interface LoadBootstrapOptions {
  /** Preview the store init will write before asking for terms. */
  store?: BootstrapFileInput['store'];
  hostname?: () => string;
  env?: NodeJS.ProcessEnv;
  configFile?: string;
  home?: string;
}

/** How root's installers read the config of a data directory that is another user's. */
export interface PlainConfigOptions {
  env: NodeJS.ProcessEnv;
  configFile?: string;
  home?: string;
  /** Who may own the config file: root, and the owner of the data directory. */
  owners: number[];
}

/** What a unit or an installer needs of the config: no secret, no reference. */
export interface PlainConfig extends Pick<
  BootstrapConfig,
  'home' | 'configFile' | 'configFileFound' | 'listen' | 'socket' | 'seed'
> {
  /** Who owns the config file, null when there is none. */
  owner: number | null;
  /** The `home` the file itself names, whatever `home` is. */
  fileHome: string | null;
  labels: string[];
  agentUser: string | null;
}

/** What `applySeed` uses of the services, so the CLI's REST facade can implement exactly this. */
export interface SeedServices {
  settings: Pick<Services['settings'], 'get' | 'isWritten' | 'updateMany'>;
  projects: Pick<
    Services['projects'],
    'find' | 'create' | 'update' | 'setOrchestratorApproval'
  >;
  people: Pick<Services['people'], 'list' | 'create' | 'update'>;
  accounts: Pick<Services['accounts'], 'list' | 'create' | 'update'>;
}

export interface SeedReport {
  /** Sections written. */
  settings: string[];
  /** Names created or (with force) updated. */
  projects: string[];
  people: string[];
  /** `provider/label` of each account. */
  accounts: string[];
  /** People who can sign in, whose seeded chat ids were not written. */
  chatAccountsLeftOut?: string[];
}

export interface ApplySeedOptions {
  services: SeedServices;
  seed: BootstrapConfig['seed'];
  /** Overwrite what already exists (`vespiary config import --force`). */
  force?: boolean;
  env?: NodeJS.ProcessEnv;
  /** Who the settings writes are attributed to. */
  by?: string;
  /** Throws for a local folder no project may have. The REST API checks its own. */
  checkFolder?: (source: string) => Promise<unknown>;
}

/** A raw seed record prior to service validation. */
export type SeedInput = Record<string, unknown>;

/** Records to apply from one section of the seed file. */
export interface SeedOptions {
  /** Raw records whose fields are checked by the receiving service. */
  inputs: SeedInput[];
  /** Whether existing records can be overwritten. */
  force: boolean;
}

/** The account seed also resolves references to secrets. */
export interface SeedAccountOptions extends SeedOptions {
  /** Environment used for `env:` references. */
  env: NodeJS.ProcessEnv;
}
