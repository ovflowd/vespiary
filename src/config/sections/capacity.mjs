import { z } from 'zod';

export const memorySize = z
  .string()
  .regex(/^[1-9]\d{0,5}[MG]$/, 'Use a size such as 8G or 512M.');

export const memoryPoolSchema = z
  .strictObject({
    maxTotal: z
      .string()
      .regex(
        /^(?:[1-9]\d{0,5}[MG]|(?:[1-9]\d?|100)%)$/,
        'Use a size such as 32G, or a share such as 75%.'
      )
      .default('75%'),
    reserveForHost: z
      .string()
      .regex(
        /^(?:[1-9]\d{0,5}[MG]|(?:0|[1-9]\d?)%)$/,
        'Use a size such as 4G, or a share such as 10%.'
      )
      .default('10%'),
    auto: z.boolean().default(true),
    pressureAvg10: z.number().min(0.1).max(100).default(5),
    loadPerCpu: z.number().min(0.1).max(100).default(1.5),
  })
  .prefault({});

const bytes = z.number().int().nonnegative();

export const memoryOfferSchema = z.strictObject({
  free: bytes,
  ceiling: bytes.positive(),
  auto: z.boolean(),
});

export const memoryOutcomeSchema = z.strictObject({
  peak: bytes,
  oom: z.boolean(),
});

export const cpuCores = z.number().min(0.01).max(9999.99).multipleOf(0.01);
export const cpuAffinity = z
  .string()
  .max(256)
  .regex(/^\d{1,5}(-\d{1,5})?(,\d{1,5}(-\d{1,5})?)*$/)
  .refine(
    value =>
      value.split(',').every(range => {
        const [first, last = first] = range.split('-').map(Number);
        return first <= last;
      }),
    'Use CPU numbers or ascending ranges, such as 0-3,6'
  );
export const jobCpuSchema = z.strictObject({
  cores: cpuCores.optional(),
  affinity: cpuAffinity.optional(),
});
export const projectCpuSchema = jobCpuSchema.extend({
  checkCores: cpuCores.optional(),
});
export const cpuOfferSchema = z.strictObject({
  free: z.number().nonnegative(),
  defaultCores: cpuCores.nullable(),
  ceiling: cpuCores,
});

/** Resolve the same reservation at lease and launch.
 * @param {unknown} input - Stored request
 * @param {{defaultCores:number|null,ceiling:number}} node - Local bounds
 * @returns {number|null} Capped cores or no quota
 */
export function requestedCores(input, node) {
  const cores = jobCpuSchema.safeParse(input).data?.cores ?? node.defaultCores;
  return cores === null ? null : Math.min(cores, node.ceiling);
}
