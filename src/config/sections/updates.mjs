import { z } from 'zod';

export const updatesSchema = z
  .strictObject({
    // Each node sends its installed package names and versions, and its OS
    // release, to api.osv.dev and reads Node.js's advisories from GitHub.
    advisories: z.boolean().default(true),
  })
  .prefault({});
