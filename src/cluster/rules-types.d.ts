import type { z } from 'zod';

import type { Settings } from '#config/types.d.ts';

import type { rulesSchema } from './primary-rules.mjs';

/** The rules a primary sends its satellites, in the shape of its settings. */
export type PrimaryRules = z.output<typeof rulesSchema>;

/** Checks and pre-push hooks, as settings or a project give them. */
export type GitRules = Pick<Settings['mergeQueue'], 'checks'> &
  Pick<Settings['gitPolicy'], 'prePush' | 'repoPrePush'>;

/** What a satellite brings to a lease. */
export interface NodeRules {
  /**
   * Whether it has its primary's current rules, asked right before a lease:
   * without them it leases nothing.
   */
  current: () => boolean;
  /**
   * Puts the rules a job came with in force, or ends those of a primary that
   * sends none. Returns why they do not apply here, or null.
   */
  follow: (answer: unknown) => Promise<string | null>;
  /**
   * Its own Git rules, added to those that come with a job, and what it lets
   * hooks reach, which the primary can only narrow.
   */
  git: GitRules & Pick<Settings['gitPolicy'], 'hookNetwork' | 'hookHosts'>;
}
