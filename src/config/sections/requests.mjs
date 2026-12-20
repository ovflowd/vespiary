import { z } from 'zod';

export const requestSettingsSchema = z
  .strictObject({
    standingAnswers: z
      .array(
        z.strictObject({
          question: z.string().trim().min(1).max(1000),
          answer: z.string().trim().min(1).max(4000),
        })
      )
      .max(100)
      .default([]),
  })
  .prefault({});
