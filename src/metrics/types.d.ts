import type {
  cpuTemperature,
  currentLoad,
  fsSize,
  graphics,
  mem,
  Systeminformation,
} from 'systeminformation';

import type { Paths } from '#core/types.d.ts';
import type { JobSummary, PidInfo, ProcStat } from '#executor/types.d.ts';

/** One mounted filesystem. */
export interface DiskStats {
  mount: string;
  fs: string;
  size: number;
  used: number;
  pct: number;
}

/** Throughput of one network interface. */
export interface NetworkStats {
  iface: string;
  rxPerSec: number;
  txPerSec: number;
}

export interface MemoryStats {
  total: number;
  /** Total minus available: page cache does not count */
  used: number;
  available: number;
  swapTotal: number;
  swapUsed: number;
}

/** One reading of the host. */
export interface HostStats {
  at: number;
  cpu: { pct: number; cores: number };
  load: [number, number, number];
  memory: MemoryStats;
  disks: DiskStats[];
  temperature: { main: number | null; max: number | null };
  network: NetworkStats[];
  uptimeSec: number;
  /** `os.arch()`, which with the node's platform says whether MLX runs */
  arch: string;
  /** GPUs with memory of their own, for what models fit */
  gpus: GpuStats[];
}

/** A GPU with memory of its own. */
export interface GpuStats {
  model: string;
  vramBytes: number;
}

/** The systeminformation calls `collectHostStats` makes. */
export interface SystemInfo {
  currentLoad: typeof currentLoad;
  mem: typeof mem;
  fsSize: typeof fsSize;
  cpuTemperature: typeof cpuTemperature;
  networkStats: (
    ifaces: string
  ) => Promise<
    Pick<Systeminformation.NetworkStatsData, 'iface' | 'rx_sec' | 'tx_sec'>[]
  >;
  graphics: typeof graphics;
  /** AMD cards' video memory by PCI address, from the amdgpu driver */
  amdVram?: () => Promise<Map<string, number>>;
}

/** CPU and memory of a job's or the orchestrator's processes. */
export interface ProcessSample {
  tasks?: number | null;
  tasksMax?: number | null;
  memoryMax?: number | null;
  id: string;
  /** Null on the first reading (a rate needs two) */
  cpuPct: number | null;
  rssBytes: number;
  diskBytes: number | null;
  processes: number;
  source: 'cgroup' | 'proc';
}

/** What one process sampling found. */
export interface ProcessSnapshot {
  jobs: ProcessSample[];
  orchestrator: ProcessSample | null;
}

/** How a process ranks when CPUs are short. */
export interface CpuPriority {
  nice: number;
  /** Its scheduling class when that yields to normal processes */
  policy: string | null;
  /** The lowest CPU weight of its control groups, null without any */
  weight: number | null;
}

/** How late the daemon's event loop ran, in milliseconds. */
export interface LoopDelay {
  p50: number;
  p99: number;
  max: number;
}

/** A reading of the event loop, and what came of the ones before it. */
export interface EventLoopDelay extends LoopDelay {
  /** Share of the time the main thread had work but no CPU */
  cpuWaitPct: number | null;
  /** Why, once the delays have stayed high */
  cause: string | null;
  /** Whether they have been fine long enough to say so */
  steady: boolean;
}

export interface EventLoopMonitor {
  start: () => void;
  stop: () => void;
  check: () => void;
  sample: () => Promise<EventLoopDelay | null>;
}

/** The latest readings the module keeps for the API. */
export interface LiveMetrics {
  eventLoop: EventLoopDelay | null;
  host: HostStats | null;
  processes: ProcessSnapshot & { at: number };
}

export interface ProcessSamplerOptions {
  paths: Paths;
  /** How often a worktree's disk usage is measured again */
  diskEveryMs?: number;
  now?: () => number;
}

export interface ProcessSampler {
  sample: (extra?: {
    orchestratorPid?: number | null;
  }) => Promise<ProcessSnapshot>;
}

/** Summed CPU time, memory and size of a process tree. */
export interface TreeUsage {
  tasks: number;
  cpuUsec: number;
  rssBytes: number;
  processes: number;
}

export interface MetricsOptions {
  /** Host and process sampling interval */
  sampleMs?: number;
  /** Worktree disk usage interval */
  diskEveryMs?: number;
  collect?: () => Promise<HostStats>;
  orchestratorPid?: () => Promise<number | null>;
  eventLoop?: EventLoopMonitor;
}

export type MetricType = 'gauge' | 'counter';

export type MetricLabels = Record<string, string | number | null | undefined>;

export interface MetricFamily {
  name: string;
  help: string;
  type: MetricType;
  samples: { labels?: MetricLabels; value: number }[];
}

/** Adds samples to one metric family. */
export interface FamilyWriter {
  set: (value: number | null | undefined, labels?: MetricLabels) => void;
}

export interface Registry {
  family: (name: string, help: string, type?: MetricType) => FamilyWriter;
  render: () => string;
}

/** Turns cumulative CPU time into a percentage between two readings per key. */
export interface CpuRates {
  rate: (key: string, cpuUsec: number) => number | null;
  keep: (keys: Set<string>) => void;
  forget: (key: string) => void;
}

/** Worktree sizes, measured again only after an interval. */
export interface DiskSizes {
  size: (id: string, worktree: string | null) => Promise<number | null>;
  keep: (keys: Set<string>) => void;
}

/** A job whose agent was launched and is still running. */
export interface LiveJob {
  id: string;
  state: JobSummary;
  pid: PidInfo;
}

/** What sampling one process tree needs. */
export interface SampleDeps {
  /** Every process, listed once per sample */
  processes: () => Promise<ProcStat[]>;
  rates: CpuRates;
  disks: DiskSizes;
}
