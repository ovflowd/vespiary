import type { DISTRO_FAMILIES } from '../constants.mjs';

export type DistroFamily = (typeof DISTRO_FAMILIES)[number];

/** What `vespiary install gpu` found on this host. */
export interface GpuHost {
  platform: NodeJS.Platform;
  vendor: 'nvidia' | 'amd' | 'apple' | null;
  /** GPU names, from nvidia-smi or lspci. */
  gpus: string[];
  /** The kernel driver is loaded: nvidia-smi answers, or /dev/kfd exists. */
  driverLoaded: boolean;
  driverVersion: string | null;
  distro: { id: string | null; family: DistroFamily | null };
  docker: { installed: boolean; rootless: boolean | null };
  /** nvidia-ctk is on PATH. */
  toolkit: boolean;
  /** nvidia-ctk's config already sets no-cgroups, which rootless needs. */
  noCgroups: boolean;
  /** The groups that own /dev/kfd and the render nodes (AMD). */
  deviceGroups: string[];
}

/** Who a GPU install step runs as. */
export type GpuStepAs = 'root' | 'user' | 'self' | 'manual';

export interface GpuStep {
  id: string;
  why: string;
  as: GpuStepAs;
  /** The command, for every kind but a file or a manual step. */
  argv?: string[];
  /** A file to write instead of a command. */
  file?: { path: string; content: string };
  /** What to do by hand, for a manual step. */
  text?: string;
}

export interface GpuPlan {
  host: GpuHost;
  /** The user whose Docker gets the GPU. */
  user: string;
  rootless: boolean;
  steps: GpuStep[];
  notes: string[];
}

export interface GpuStepResult {
  id: string;
  status: 'ran' | 'failed' | 'pending' | 'manual';
  /** The command line to run by hand, for a pending or manual step. */
  command: string;
  error?: string;
}
