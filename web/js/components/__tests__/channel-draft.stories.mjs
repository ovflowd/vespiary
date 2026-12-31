import { useState } from 'preact/hooks';
import { expect, fn, userEvent, waitFor } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { ChannelForm } from '../channels/channel-form.mjs';
import { DraftProvider } from '../draft-status.mjs';

/** @import { VNode } from 'preact' */
/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const channel = {
  id: 'telegram',
  platform: 'telegram',
  label: 'Existing bot',
  secrets: { botToken: 'secret:existing' },
};
const patch = fn();

/**
 * Reopen both forms within the same dashboard session.
 * @returns {VNode} Markup for the draft provider.
 */
function Demo() {
  const [editing, edit] = useState(false);
  return html`<${DraftProvider} scope="channel-draft-story">
    <button type="button" onClick=${() => edit(!editing)}>
      ${editing ? 'New Telegram bot' : 'Edit existing bot'}
    </button>
    <${ChannelForm}
      key=${String(editing)}
      existingIds=${[channel.id]}
      platform="telegram"
      channel=${editing ? channel : undefined}
      onDone=${() => {}}
    />
  <//>`;
}

/** @type {Meta<typeof ChannelForm>} */
export default {
  title: 'Forms/ChannelDraft',
  component: ChannelForm,
  render: () => html`<${Demo} />`,
  beforeEach: () => {
    const fetch = globalThis.fetch;
    patch.mockClear();
    globalThis.fetch = async (input, config) => {
      if (
        String(input).endsWith('/messaging/channels/telegram') &&
        config?.method === 'PATCH'
      ) {
        const body = JSON.parse(String(config.body));
        patch(body);
        return Response.json({ ...channel, ...body });
      }
      return fetch(input, config);
    };
    return () => {
      globalThis.fetch = fetch;
    };
  },
};

/** @type {StoryObj<typeof ChannelForm>} */
export const CreateAndEdit = {
  play: async ({ canvas }) => {
    await expect(canvas.getByText(/presses Start once/)).toBeVisible();
    await expect(canvas.getByLabelText('Enabled')).toBeChecked();
    await userEvent.type(canvas.getByLabelText('Bot token'), 'new-bot-token');
    await userEvent.click(
      canvas.getByRole('button', { name: 'Edit existing bot' })
    );
    await expect(canvas.queryByLabelText('Enabled')).toBeNull();
    await expect(canvas.getByText(/Everyone in the group/)).toBeVisible();
    await expect(canvas.getByLabelText('Approval requests')).not.toBeChecked();
    await userEvent.click(canvas.getByLabelText('Alerts'));
    await userEvent.type(canvas.getByLabelText('Label'), ' renamed');
    await userEvent.click(canvas.getByLabelText(/^Accept commands/));
    await userEvent.click(canvas.getByRole('button', { name: 'Save channel' }));
    await waitFor(() =>
      expect(patch).toHaveBeenCalledExactlyOnceWith({
        label: 'Existing bot renamed',
        groupMessages: ['alerts'],
        commands: false,
      })
    );
    await userEvent.click(
      canvas.getByRole('button', { name: 'New Telegram bot' })
    );
    await expect(canvas.getByLabelText('Bot token')).toHaveValue(
      'new-bot-token'
    );
  },
};
