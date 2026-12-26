import { expect } from 'storybook/test';

import { UnreachableNodes } from '../unreachable-nodes.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

/** @param {string} name - Its name
 * @param {string} [error] - Why it gave no answer
 * @returns {{ node: { id: string; name: string }; error: string | undefined }} The name, name and error.
 */
const node = (name, error) => ({ node: { id: `id-${name}`, name }, error });

/** @type {Meta<typeof UnreachableNodes>} */
export default {
  title: 'Feedback/UnreachableNodes',
  component: UnreachableNodes,
};

/** Offline nodes share a line, and one that answered is not named.
 * @type {StoryObj<typeof UnreachableNodes>} */
export const Offline = {
  args: {
    entries: [
      node('build-1'),
      node('build-2', 'build-2 is offline: it has no tunnel to this node'),
      node('build-3', 'build-3 is offline: it has no tunnel to this node'),
      node('laptop', 'took too long to answer'),
    ],
  },
  play: async ({ canvas }) => {
    await expect(canvas.getByText('build-2, -3 are offline.')).toBeVisible();
    await expect(
      canvas.getByText('laptop · took too long to answer')
    ).toBeVisible();
    await expect(canvas.queryByText(/build-1/)).toBeNull();
  },
};
