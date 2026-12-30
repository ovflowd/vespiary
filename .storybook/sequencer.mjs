import { readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

import { BaseSequencer } from 'vitest/node';

import { share } from '../scripts/shard.mjs';

/** @import { TestSpecification } from 'vitest/node' */

/** Seconds of a story file that is not in the list of slow ones. */
const USUAL = 1.7;
const ROOT = join(import.meta.dirname, '..');
const LIST = join(ROOT, 'test/slow-stories.json');

/**
 * Deals the story files out so that every shard takes about as long. Vitest's
 * own way gives each shard as many files, however long they take.
 */
export class StorySequencer extends BaseSequencer {
  /**
   * @param {TestSpecification[]} specs - Every story file, once per project
   * @returns {Promise<TestSpecification[]>} Those of this shard
   */
  async shard(specs) {
    const { index, count } = this.ctx.config.shard ?? { index: 1, count: 1 };
    const files = Map.groupBy(specs, ({ moduleId }) =>
      relative(ROOT, moduleId)
    );
    const slow = JSON.parse(readFileSync(LIST, 'utf8'));
    const mine = share([...files.keys()], `${index}/${count}`, slow, USUAL);
    return mine.flatMap(file => files.get(file) ?? []);
  }
}
