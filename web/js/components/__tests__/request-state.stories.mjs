import { RequestState } from '../request-state.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

/** @type {Meta<typeof RequestState>} */
export default {
  title: 'Components/RequestState',
  component: RequestState,
};

const updatedAt = Date.now() - 180000;

/** @type {StoryObj<typeof RequestState>} */
export const Orchestrator = {
  args: { request: { waitingOn: 'agent', updatedAt } },
};

/** @type {StoryObj<typeof RequestState>} */
export const You = {
  args: { forYou: true, request: { waitingOn: 'human', updatedAt } },
};

/** @type {StoryObj<typeof RequestState>} */
export const Owner = {
  args: { request: { waitingOn: 'human', updatedAt, waitingForName: 'Robin' } },
};

/** @type {StoryObj<typeof RequestState>} */
export const AutomaticAnswer = {
  args: { request: { waitingOn: 'none', updatedAt, closeReason: 'auto' } },
};

/** @type {StoryObj<typeof RequestState>} */
export const Answered = {
  args: { request: { waitingOn: 'none', updatedAt, closeReason: 'answered' } },
};

/** @type {StoryObj<typeof RequestState>} */
export const Closed = {
  args: { request: { waitingOn: 'none', updatedAt, status: 'closed' } },
};
