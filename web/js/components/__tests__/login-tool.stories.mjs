import { expect, userEvent, within } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { SignIn } from '../../pages/accounts/sign-in/dialog.mjs';
import { LoginTool, GitLoginTool, MissingTool } from '../login-tool.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

/** @type {Meta<typeof MissingTool>} */
export default {
  title: 'Accounts/MissingTool',
  subcomponents: { LoginTool, GitLoginTool },
  component: MissingTool,
  args: {
    owner: true,
    tool: {
      id: 'copilot',
      installed: false,
      canInstall: true,
      message: "GitHub Copilot isn't installed on worker-1",
      command: 'vespiary install agents copilot',
    },
  },
};

/** @type {StoryObj<typeof MissingTool>} */
export const SignInDialog = {
  beforeEach: ({ args }) => {
    const real = globalThis.fetch;
    let installed = false;
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith('/login-tools/copilot') && init?.method === 'POST') {
        installed = true;
      }
      if (
        url.endsWith('/login-tools') ||
        url.endsWith('/login-tools/copilot')
      ) {
        return Response.json({ tools: [{ ...args.tool, installed }] });
      }
      if (url.endsWith('/accounts/work/login')) {
        return Response.json({
          flows: [{ method: 'device', label: 'Device code' }],
          command: 'copilot login',
        });
      }
      return real(input, init);
    };
    return () => {
      globalThis.fetch = real;
    };
  },
  render: () =>
    html`<${SignIn}
      account=${{ id: 'work', provider: 'copilot' }}
      onClose=${() => {}}
    />`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const install = await canvas.findByRole('button', {
      name: 'Install copilot',
    });
    await expect(
      canvas.getByText(/GitHub Copilot isn't installed on worker-1/)
    ).toBeVisible();
    await expect(canvas.queryByText('Start sign-in')).toBeNull();
    await userEvent.click(install);
    const start = await canvas.findByRole('button', { name: 'Start sign-in' });
    await expect(start).toBeEnabled();
  },
};
/** @type {StoryObj<typeof MissingTool>} */
export const AccountBadge = { args: { compact: true } };
/** @type {StoryObj<typeof MissingTool>} */
export const CommandOnly = { args: { owner: false } };

/** @type {StoryObj<typeof MissingTool>} */
export const CustomCommand = {
  args: {
    tool: {
      id: 'codex',
      installed: false,
      canInstall: false,
      command: null,
      message: 'Fix providers.codex.command on this node or reset it to codex.',
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(
      canvas.getByText('The program set for OpenAI Codex is not on this node.')
    ).toBeVisible();
    await expect(
      canvas.getByRole('link', { name: 'Change it in Settings' })
    ).toHaveAttribute('href', '#/settings/providers/codex');
    await expect(canvas.queryByText(/providers\.codex/)).toBeNull();
    await expect(canvas.queryByRole('button', { name: /install/i })).toBeNull();
  },
};
