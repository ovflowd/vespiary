import { z } from 'zod';

import { positiveInt } from '../fields.mjs';

export const runnersSchema = z
  .strictObject({
    // Written by `vespiary install runners` as root; lists the slot users,
    // their uids and the health ports. Without it a node has no runners.
    manifest: z
      .string()
      .regex(/^\//, 'an absolute path')
      .default('/etc/vespiary/runners.json'),
    pollSec: positiveInt.max(300).default(10),
    approval: z
      .strictObject({
        // Jobs the orchestrator queues while a runner request is open, or
        // within this long of the last one changing, wait for a human.
        windowMin: positiveInt.max(10_080).default(1440),
        timeoutSec: positiveInt.min(60).max(86_400).default(86_400),
      })
      .prefault({}),
    alerts: z
      .strictObject({
        downAfterSec: positiveInt.max(3600).default(180),
        repeatMin: positiveInt.max(1440).default(30),
      })
      .prefault({}),
  })
  .prefault({});
