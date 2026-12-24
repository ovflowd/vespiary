import { z } from 'zod';

/** The node that signs in, by id or name; this one when left out. */
const nodeRef = z.string().min(1).max(100).optional();

export const loginStartBody = z.strictObject({
  method: z.string().min(1).max(64).optional(),
  node: nodeRef,
});

export const loginCancelQuery = z.strictObject({ node: nodeRef });

export const loginCodeBody = z.strictObject({
  code: z.string().trim().min(1).max(4096),
});
