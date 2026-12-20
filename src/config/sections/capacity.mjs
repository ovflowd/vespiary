import { z } from 'zod';

export const memorySize = z.string().regex(/^[1-9]\d{0,5}[MG]$/);

export const memoryPoolSchema = z
  .strictObject({
    maxTotal: z
      .string()
      .regex(/^(?:[1-9]\d{0,5}[MG]|(?:[1-9]\d?|100)%)$/)
      .default('75%'),
    reserveForHost: z
      .string()
      .regex(/^(?:[1-9]\d{0,5}[MG]|(?:0|[1-9]\d?)%)$/)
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
