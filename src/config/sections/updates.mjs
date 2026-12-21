import { z } from 'zod';

export const updatesSchema = z
  .strictObject({
    cluster: z
      .strictObject({
        auto: z.enum(['off', 'after-primary']).default('off'),
        window: z
          .string()
          .regex(/^(?:[01]\d|2[0-3]):[0-5]\d-(?:[01]\d|2[0-3]):[0-5]\d$/)
          .default('00:00-00:00'),
      })
      .prefault({}),
    // Each node sends its installed package names and versions, and its OS
    // release, to api.osv.dev and reads Node.js's advisories from GitHub.
    advisories: z.boolean().default(true),
  })
  .prefault({});
