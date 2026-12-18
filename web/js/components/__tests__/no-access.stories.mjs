import { NoAccess } from '../no-access.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

/** @type {Meta<typeof NoAccess>} */
export default {
  title: 'Feedback/NoAccess',
  component: NoAccess,
  args: { title: 'Settings', person: 'Ana' },
};

/** @type {StoryObj<typeof NoAccess>} */
export const ForAPerson = {};

/** @type {StoryObj<typeof NoAccess>} */
export const WithoutAPerson = { args: { title: 'Security', person: null } };

/** @type {StoryObj<typeof NoAccess>} */
export const LimitedToSomeProjects = {
  args: { title: 'Orchestrator', reason: 'projects' },
};
