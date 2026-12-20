import { CapacityPanel } from '../capacity-panel.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const gib = 2 ** 30;
const pool = {
  max: 12 * gib,
  used: 4 * gib,
  reserved: gib,
  reserve: 2 * gib,
  hostFree: 8 * gib,
  enforcedMax: 12 * gib,
  slots: { memory: 4, cpu: 3, limit: 2 },
  reason: null,
  jobs: [
    {
      id: 'j_build',
      title: 'Build UI',
      current: 3 * gib,
      estimate: 4 * gib,
      peak: 3 * gib,
      paused: false,
    },
    {
      id: 'j_review',
      title: 'Review UI',
      current: gib,
      estimate: gib,
      peak: gib,
      paused: false,
    },
  ],
};

/** @type {Meta<typeof CapacityPanel>} */
export default {
  title: 'Status/Capacity',
  component: CapacityPanel,
  args: { pool },
};

/** @type {StoryObj<typeof CapacityPanel>} */
export const Available = {};

/** @type {StoryObj<typeof CapacityPanel>} */
export const Pressured = {
  args: {
    pool: {
      ...pool,
      reason: 'Memory pressure',
      slots: { ...pool.slots, memory: 0 },
      jobs: pool.jobs.map(job => ({ ...job, paused: job.id === 'j_review' })),
    },
  },
};

/** @type {StoryObj<typeof CapacityPanel>} */
export const Unavailable = { args: { pool: null } };
