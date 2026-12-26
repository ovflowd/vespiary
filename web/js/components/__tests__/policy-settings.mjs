import { z } from 'zod';

import { gitPolicySchema } from '../../../../src/config/sections/git-policy.mjs';
import { landingSchema } from '../../../../src/config/sections/landing.mjs';
import { mergeQueueSchema } from '../../../../src/config/sections/merge-queue.mjs';

const SECTIONS = {
  mergeQueue: z.toJSONSchema(mergeQueueSchema, { io: 'input' }),
  gitPolicy: z.toJSONSchema(gitPolicySchema, { io: 'input' }),
};
const DEFAULTS = {
  mergeQueue: mergeQueueSchema.parse({}),
  gitPolicy: gitPolicySchema.parse({}),
  landing: landingSchema.parse({}),
};

/**
 * Answers the requests of the project editor's merge queue, landing approval
 * and Git policy cards, so a story that opens the editor mocks only what it tests.
 *
 * @param {string} path - The request path
 * @returns {Response | null} The answer, or null for any other path
 */
export const policySettings = path => {
  if (path.endsWith('/settings/schema')) {
    return Response.json({ sections: SECTIONS });
  }
  for (const [section, value] of Object.entries(DEFAULTS)) {
    if (path.endsWith(`/settings/${section}`)) {
      return Response.json({ value });
    }
  }
  return null;
};
