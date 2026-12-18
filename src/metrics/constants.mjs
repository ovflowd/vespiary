import { MINUTE_MS } from '#core/constants.mjs';

/** Host and process sampling interval. */
export const SAMPLE_MS = 10_000;

/** How often a running job's worktree size is measured again. */
export const DISK_EVERY_MS = 5 * MINUTE_MS;

/**
 * Entries a worktree walk visits at most, so a huge node_modules cannot stall
 * the sampler.
 */
export const MAX_WALK_ENTRIES = 500_000;

/** `st_blocks` counts 512-byte units whatever the filesystem block size. */
export const STAT_BLOCK_BYTES = 512;

/** How often the GPUs are probed again: the probe is slow, cards rarely change. */
export const GPU_PROBE_EVERY_MS = 60 * MINUTE_MS;

/** Less video memory than this is an integrated GPU's share of RAM. */
export const MIN_VRAM_MB = 1024;

/** Filesystems that hold no data of their own. */
export const PSEUDO_FS =
  /^(tmpfs|devtmpfs|overlay|squashfs|ramfs|proc|sysfs|nsfs|efivarfs|fuse\..*)$/;

/** Host names that can only mean this machine. */
export const LOOPBACK_HOST =
  /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])(?::\d+)?$/i;

/** Headers a reverse proxy adds when it relays a request. */
export const FORWARDING_HEADERS = Object.freeze([
  'x-forwarded-for',
  'forwarded',
  'x-real-ip',
]);

/** The sample id of the orchestrator's process tree. */
export const ORCHESTRATOR_ID = 'orchestrator';

/** Prometheus text exposition format 0.0.4. */
export const PROMETHEUS_CONTENT_TYPE =
  'text/plain; version=0.0.4; charset=utf-8';

export const METRIC_NAME = /^[a-zA-Z_:][a-zA-Z0-9_:]*$/;

/** Usage windows of the overview, in days. */
export const OVERVIEW_WINDOWS = Object.freeze({ day: 1, week: 7, month: 30 });
