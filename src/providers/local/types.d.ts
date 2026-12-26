import type { runCommand } from '#core/process.mjs';
import type { GpuStats } from '#metrics/types.d.ts';

import type { LocalRuntimeId } from '../types.d.ts';
import type { CATALOGUE_TAGS } from './constants.mjs';

/** A model server as the settings name it. */
export interface LocalServer {
  id: LocalRuntimeId;
  url: string;
  /** Who besides root, Ollama and the daemon may run it: `*` for anyone */
  serverUser?: string | null;
}

/** A model a local runtime has on disk. */
export interface LocalModel {
  /** The name a run asks for, such as `qwen3-coder:30b` */
  name: string;
  /** Bytes on disk, when the runtime says */
  size?: number;
  /** Parameter count and quantization, such as `30.5B Q4_K_M` */
  detail?: string;
}

export type CatalogueTag = (typeof CATALOGUE_TAGS)[number];

/** One size or quantization of a catalogue model. */
export interface CatalogueVariant {
  /** What a pull asks for: `qwen3:8b`, or a Hugging Face repo for MLX */
  id: string;
  label: string;
  sizeBytes: number;
  /** The context window as the source writes it, such as `40K` */
  context: string | null;
  /** The tag a bare name pulls */
  default?: true;
}

/** A model the catalogue offers, with its sizes. */
export interface CatalogueModel {
  runtime: LocalRuntimeId;
  name: string;
  family: string;
  sourceUrl: string;
  updatedAt: string;
  downloads: number;
  description: string | null;
  license: string | null;
  tags: CatalogueTag[];
  variants: (CatalogueVariant & {
    requiredBytes?: number;
    fits?: ModelFit[];
  })[];
}

/** What a node offers a model to run in. */
export interface NodeHardware {
  ramBytes: number | null;
  gpus: GpuStats[];
  /** Apple silicon: the GPU shares the RAM */
  unified: boolean;
}

export type FitLevel = 'gpu' | 'partial' | 'cpu' | 'none' | 'unknown';

/** Whether a model fits one node, and a line saying so. */
export interface ModelFit {
  nodeId: string;
  node: string;
  level: FitLevel;
  text: string;
}

/** A node as the catalogue weighs it. */
export interface FitNode {
  id: string;
  name: string;
  /** `darwin-arm64`, as runtimes list their platforms */
  platformArch: string;
  hardware: NodeHardware | null;
}

export interface CatalogueQuery {
  q?: string;
  runtime?: LocalRuntimeId;
  tag?: CatalogueTag;
  nodes?: FitNode[];
}

/** A model a node's runtime has. */
export interface InstalledModel {
  name: string;
  sizeBytes: number | null;
  detail: string | null;
  modifiedAt: number | null;
  /** In memory now (Ollama's `/api/ps`) */
  loaded: boolean;
}

/** One runtime's models on a node. */
export interface RuntimeModels {
  runtime: LocalRuntimeId;
  url: string;
  supported: boolean;
  running: boolean;
  error: string | null;
  models: InstalledModel[];
}

export type PullState = 'running' | 'done' | 'failed';

/** A pull on a node, running or recently finished. */
export interface ModelPull {
  runtime: LocalRuntimeId;
  model: string;
  state: PullState;
  status: string;
  completedBytes: number;
  totalBytes: number;
  startedAt: number;
  finishedAt: number | null;
  error: string | null;
}

/** What a node says of its models. */
export interface NodeModels {
  runtimes: RuntimeModels[];
  pulls: ModelPull[];
}

/** A node's models, pulls and removals, run on the node itself. */
export interface ModelManager {
  list(): Promise<NodeModels>;
  pull(request: {
    runtime: LocalRuntimeId;
    model: string;
    finished?: (pull: ModelPull) => Promise<void>;
  }): Promise<ModelPull>;
  remove(request: {
    runtime: LocalRuntimeId;
    model: string;
  }): Promise<{ removed: boolean }>;
  stop(): void;
}

export interface ModelManagerDeps {
  /** The `providers` settings, read on each call */
  providers: () => Promise<Record<string, any>>;
  fetch?: typeof fetch;
  clock: { now: () => number };
  platform?: string;
  arch?: string;
  /** Runs `mlx_lm.generate`, which downloads an MLX model */
  run?: typeof runCommand;
  /** Called when a runtime's models changed */
  onChange?: (runtime: LocalRuntimeId) => void;
}

/** The operating-system user running a local server. */
export interface ServerOwner {
  /** Numeric user ID. */
  uid: number;
  /** User name, when it can be resolved. */
  name: string | null;
}
