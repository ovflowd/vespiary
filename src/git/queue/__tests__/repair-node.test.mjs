import assert from 'node:assert/strict';
import { it } from 'node:test';

import { notFound } from '#core/errors.mjs';

import { reviewDecisionReason } from '../grant-reviews.mjs';

/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import {Entry,Lane} from '../types.d.ts' */

const SATELLITE = 'A satellite took part in repairing this work.';

/** @param {string[]} onSatellite - Jobs a satellite ran
 * @param {string[]} [gone] - Jobs no longer kept
 * @returns {Promise<string|undefined>} Why the repaired work needs a person */
async function reason(onSatellite, gone = []) {
  const entry = /** @type {Entry} */ (
    /** @type {unknown} */ ({
      id: 'work',
      integration: 'integrate',
      repair: { attempts: [{ id: 'writer' }, { id: '' }], review: 'short' },
    })
  );
  const jobs = {
    workBases: async () => new Map([['work', 'main']]),
    independentReview: async () => true,
    get: async (/** @type {string} */ id) => {
      if (gone.includes(id)) {
        throw notFound('gone');
      }
      return { metadata: onSatellite.includes(id) ? { ranOn: ['n'] } : {} };
    },
  };
  const services = { jobs, projects: { get: async () => ({}) } };
  const found = await reviewDecisionReason(
    /** @type {ModuleContext} */ (/** @type {unknown} */ ({ services })),
    /** @type {Lane} */ (
      /** @type {unknown} */ ({
        project: 'p',
        base: 'main',
        entries: [entry],
      })
    ),
    entry
  );
  return found?.reason ?? found?.warning;
}

it('asks a person when a satellite integrated, wrote or reviewed a repair', async () => {
  for (const id of ['integrate', 'writer', 'short']) {
    const found = await reason([id]);
    assert.equal(found, SATELLITE, id);
  }
  const lost = await reason([], ['writer']);
  assert.equal(lost, SATELLITE);
});

it('keeps a repair of the primary alone as it was', async () => {
  const own = await reason([]);
  assert.notEqual(own, SATELLITE);
});
