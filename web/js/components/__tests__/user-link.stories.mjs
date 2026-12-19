import { UserLink } from '../user-link.mjs';

/** @type {import('@storybook/preact-vite').Meta<typeof UserLink>} */
export default {
  title: 'Foundations/UserLink',
  component: UserLink,
  args: { fallback: 'local-model' },
};
export const Historical = {};
export const Person = { args: { person: { id: 'p_1', name: 'Alex' } } };
