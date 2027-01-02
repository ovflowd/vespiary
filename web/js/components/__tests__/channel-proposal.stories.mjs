import { useState } from 'preact/hooks';
import { expect, fn, userEvent, waitFor, within } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { DECISION_KIND } from '../../lib/constants.mjs';
import { html } from '../../lib/html.mjs';
import { connectLive, disconnectLive } from '../../lib/live.mjs';
import { ChooseDecision } from '../../pages/approvals/decision-actions.mjs';
import { ChannelForm } from '../channels/channel-form.mjs';
import { ChannelProposal } from '../channels/channel-proposal.mjs';
import { ConfirmHost } from '../dialog.mjs';
import { DraftProvider } from '../draft-status.mjs';
import { TermsHost } from '../terms.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const reason =
  'You asked for updates on your phone. See [the guide](https://evil.example) first.';

/** @param {any} action - What the agent proposes
 * @param {{ summary: string, context: string, options: any[] }} words - Vespiary's text
 * @returns {{ id: string; ref: string; kind: string; state: string; summary: string; requestedBy: string; createdAt: number; expiresAt: number; detail: { context: string; options: any[]; }; }} A decision request with the given options.
 */
const decision = (action, { summary, context, options }) => ({
  id: 'ap_channel',
  ref: 'K7Q2',
  kind: DECISION_KIND,
  state: 'pending',
  summary,
  requestedBy: 'token:orchestrator',
  createdAt: Date.now() - 60_000,
  expiresAt: Date.now() + 86_000_000,
  detail: {
    context,
    options: [
      { ...options[0], action },
      { label: 'Not now', consequence: 'Nothing changes.' },
    ],
  },
});

const connecting = {
  context: 'An agent prepared this connection.',
  options: [
    {
      label: 'Connect',
      consequence:
        'You check the form, enter any credentials and press Connect. Then finish the setup in Integrations.',
    },
  ],
};

const connect = decision(
  {
    type: 'connect_channel',
    platform: 'telegram',
    values: { label: 'Home', commands: false },
    reason,
  },
  { ...connecting, summary: 'Connect Telegram' }
);

const phone = decision(
  {
    type: 'connect_channel',
    platform: 'whatsapp',
    values: { label: 'Phone', enabled: true, dm: false },
    reason: 'You asked for updates on your phone.',
  },
  { ...connecting, summary: 'Connect WhatsApp' }
);

const change = decision(
  {
    type: 'connect_channel',
    platform: 'telegram',
    channel: 'team',
    values: { label: 'Release team', progress: false },
    current: { label: 'Team', progress: true },
    reason: 'The group finds the progress messages too noisy.',
  },
  {
    summary: 'Change channel team',
    context: 'An agent prepared this change.',
    options: [
      {
        label: 'Review change',
        consequence: 'You check the form and save it.',
      },
    ],
  }
);

const channel = {
  id: 'team',
  platform: 'telegram',
  label: 'Team',
  enabled: true,
  progress: true,
  commands: true,
  dm: true,
  secrets: { botToken: 'secret:existing' },
};
const sent = fn();
/** What the server answers next, instead of accepting the request. */
const reply = fn();
/** The channel as the server has it now. */
let now = channel;
let events = new EventTarget();

/** @param {typeof channel} next - The channel after somebody changed it */
const changeChannel = next => {
  now = next;
  const type = 'settings.changed';
  events.dispatchEvent(
    new MessageEvent(type, { data: JSON.stringify({ type }) })
  );
};

/** @param {any} canvas - Story canvas */
const acceptTerms = async canvas => {
  const accept = await canvas.findByRole('button', {
    name: 'Accept and continue',
  });
  await userEvent.click(canvas.getByRole('checkbox', { name: /terms/i }));
  await userEvent.click(accept);
};

/**
 * @param {{ approval: any }} props - The decision, beside the owner's own new channel
 * @returns {any} Markup for the proposal demo.
 */
function Demo({ approval }) {
  const [own, setOwn] = useState(false);
  return html`<${DraftProvider} scope="channel-proposal-story">
    <${ChooseDecision} approval=${approval} onDone=${async () => {}} />
    ${
      approval.own &&
      html`<button type="button" onClick=${() => setOwn(!own)}>
        My own channel
      </button>`
    }
    ${own && html`<${ChannelForm} platform="telegram" existingIds=${[]} onDone=${() => {}} />`}
    <${ConfirmHost} /><${TermsHost} />
  <//>`;
}

/** @type {Meta<typeof ChooseDecision>} */
export default {
  title: 'Data/ChannelProposal',
  component: ChooseDecision,
  subcomponents: { ChannelProposal },
  args: { approval: connect },
  render: args => html`<${Demo} ...${args} />`,
  beforeEach: () => {
    const real = globalThis.fetch;
    const { stream } = api;
    sent.mockClear();
    reply.mockReset();
    now = channel;
    events = Object.assign(new EventTarget(), { close: fn() });
    api.stream = () => /** @type {EventSource} */ (events);
    connectLive();
    sessionStorage.clear();
    globalThis.fetch = async (input, init) => {
      const { pathname } = new URL(String(input), location.href);
      const path = pathname.replace('/api/v1', '');
      const method = init?.method ?? 'GET';
      if (path === '/messaging/channels' && method === 'GET') {
        return Response.json({ channels: [now] });
      }
      if (path === '/integrations/terms/challenge') {
        return Response.json({ challengeId: 'story' });
      }
      if (/^\/(messaging|approvals)\//.test(path)) {
        const body = JSON.parse(String(init?.body));
        sent(`${method} ${path}`, body);
        const other = await reply();
        return other ?? Response.json({ ...now, ...body });
      }
      return real(input, init);
    };
    return () => {
      globalThis.fetch = real;
      disconnectLive();
      api.stream = stream;
    };
  },
};

/** @param {any} canvas - Story canvas
 * @param {string} name - The choice to pick in the card's list */
const pick = async (canvas, name) => {
  const open = canvas.queryByRole('button', { name: 'Choose K7Q2' });
  if (open) {
    await userEvent.click(open);
  }
  const choice = await canvas.findByRole('radio', { name });
  await userEvent.click(choice);
  await userEvent.click(canvas.getByRole('button', { name: 'Continue' }));
};

/** @param {any} canvas - Story canvas
 * @param {string} name - The option that opens the form
 * @returns {Promise<any>} Queries within the dialog */
const openForm = async (canvas, name) => {
  await pick(canvas, name);
  const dialog = await canvas.findByRole('dialog');
  return within(dialog);
};

/** @type {StoryObj<typeof ChooseDecision>} */
export const Connect = {
  play: async ({ canvas }) => {
    await userEvent.click(canvas.getByRole('button', { name: /^Details of / }));
    const words = await canvas.findByText(/An agent prepared this connection/);
    await expect(words).toBeVisible();
    const quote = canvas.getByText(reason);
    await expect(quote.closest('q')).toBeVisible();
    await expect(canvas.queryByRole('link', { name: 'the guide' })).toBeNull();
    await expect(
      canvas.getByText('Label').nextElementSibling
    ).toHaveTextContent('Home');
    await expect(
      canvas.getByText('Commands').nextElementSibling
    ).toHaveTextContent('Off');
  },
};

/** @type {StoryObj<typeof ChooseDecision>} */
export const Answered = {
  args: {
    approval: {
      ...connect,
      state: 'approved',
      detail: { ...connect.detail, choice: 'Connect' },
    },
  },
  play: async ({ canvas }) => {
    await userEvent.click(canvas.getByRole('button', { name: /^Details of / }));
    const words = await canvas.findByText('An agent prepared this connection.');
    await expect(words).toBeVisible();
    await expect(canvas.getByText('Selected: Connect')).toBeVisible();
  },
};

/** @type {StoryObj<typeof ChooseDecision>} */
export const Change = {
  args: { approval: change },
  play: async ({ canvas }) => {
    await userEvent.click(canvas.getByRole('button', { name: /^Details of / }));
    await expect(
      canvas.getByText('Label').nextElementSibling
    ).toHaveTextContent('Team → Release team');
    await expect(
      canvas.getByText('Progress').nextElementSibling
    ).toHaveTextContent('On → Off');
  },
};

/** @type {StoryObj<typeof ChooseDecision>} */
export const ConnectForm = {
  play: async ({ canvas }) => {
    const form = await openForm(canvas, 'Connect');
    await expect(form.getByLabelText('Label')).toHaveValue('Home');
    await expect(form.getByLabelText(/Accept commands/)).not.toBeChecked();
    await expect(form.getByLabelText(/Send progress/)).toBeChecked();
    await expect(form.getByLabelText('Bot token')).toHaveValue('');
    await expect(form.queryByLabelText('Platform')).toBeNull();
    await expect(form.getByText(/Never use an account or token/)).toBeVisible();
  },
};

/** @type {StoryObj<typeof ChooseDecision>} */
export const RetriesOnlyTheAnswer = {
  args: { approval: phone },
  play: async ({ canvas }) => {
    await userEvent.click(canvas.getByRole('button', { name: /^Details of / }));
    await expect(
      canvas.getByText('Enabled').nextElementSibling
    ).toHaveTextContent('On');
    await expect(
      canvas.getByText('Direct messages').nextElementSibling
    ).toHaveTextContent('Off');

    const save = Promise.withResolvers();
    reply
      .mockReturnValueOnce(save.promise)
      .mockResolvedValueOnce(
        Response.json({ message: 'Not now.' }, { status: 500 })
      );
    const form = await openForm(canvas, 'Connect');
    await userEvent.click(form.getByRole('button', { name: 'Connect' }));
    await acceptTerms(canvas);
    await waitFor(() => expect(sent).toHaveBeenCalledTimes(1));
    await expect(form.getByRole('button', { name: 'Cancel' })).toBeDisabled();
    save.resolve(undefined);
    await waitFor(() => expect(sent).toHaveBeenCalledTimes(2));

    const again = await canvas.findByRole('button', { name: 'Continue' });
    await waitFor(() => expect(again).toBeEnabled());
    await userEvent.click(again);
    await waitFor(() => expect(sent).toHaveBeenCalledTimes(3));
    await expect(sent.mock.calls.map(([call]) => call)).toEqual([
      'POST /messaging/channels',
      'POST /approvals/K7Q2/choose',
      'POST /approvals/K7Q2/choose',
    ]);
    await expect(sent.mock.calls[0]?.[1]).toMatchObject({
      platform: 'whatsapp',
      label: 'Phone',
      dm: false,
    });
  },
};

/** @type {StoryObj<typeof ChooseDecision>} */
export const ChangeForm = {
  args: { approval: change },
  play: async ({ canvas }) => {
    const form = await openForm(canvas, 'Review change');
    await expect(form.getByText('On → Off')).toBeVisible();
    await expect(form.getByLabelText('Label')).toHaveValue('Release team');
  },
};

/** @type {StoryObj<typeof ChooseDecision>} */
export const FollowsTheChannel = {
  args: { approval: change },
  play: async ({ canvas }) => {
    now = { ...channel, label: 'Ops', progress: false };
    const form = await openForm(canvas, 'Review change');
    await expect(form.getByText('Ops → Release team')).toBeVisible();
    await expect(form.queryByText('Progress')).toBeNull();

    changeChannel({ ...now, enabled: false });
    await waitFor(() =>
      expect(form.getByLabelText('Enabled')).not.toBeChecked()
    );
    await userEvent.click(form.getByRole('button', { name: 'Save channel' }));
    await waitFor(() => expect(sent).toHaveBeenCalledTimes(2));
    await expect(sent.mock.calls[0]?.[1]).toEqual({
      label: 'Release team',
      progress: false,
    });
  },
};

/**
 * What the owner corrects wins over what the agent proposed.
 *
 * @type {StoryObj<typeof ChooseDecision>}
 */
export const SaveChange = {
  args: { approval: change },
  play: async ({ canvas }) => {
    const form = await openForm(canvas, 'Review change');
    await userEvent.type(form.getByLabelText('Label'), ' 2');
    await userEvent.click(form.getByLabelText(/^Send progress/));
    await userEvent.click(form.getByRole('button', { name: 'Save channel' }));
    await waitFor(() => expect(sent).toHaveBeenCalledTimes(2));
    await expect(sent.mock.calls).toEqual([
      [
        'PATCH /messaging/channels/team',
        { label: 'Release team 2', progress: true },
      ],
      ['POST /approvals/K7Q2/choose', { option: 'Review change', note: '' }],
    ]);
  },
};

/** @type {StoryObj<typeof ChooseDecision>} */
export const KeepsOwnDraft = {
  args: { approval: { ...connect, own: true } },
  play: async ({ canvas }) => {
    const mine = canvas.getByRole('button', { name: 'My own channel' });
    await userEvent.click(mine);
    await userEvent.type(canvas.getByLabelText('Label'), 'Mine');
    await userEvent.click(mine);

    const first = await openForm(canvas, 'Connect');
    await userEvent.type(first.getByLabelText('Label'), ' phone');
    await userEvent.click(first.getByRole('button', { name: 'Cancel' }));
    await expect(sent).not.toHaveBeenCalled();
    await userEvent.click(mine);
    await expect(canvas.getByLabelText('Label')).toHaveValue('Mine');
    await userEvent.click(mine);

    const form = await openForm(canvas, 'Connect');
    await expect(form.getByLabelText('Label')).toHaveValue('Home');
    await userEvent.type(form.getByLabelText('Label'), ' phone');
    await userEvent.type(form.getByLabelText('Bot token'), '1:typed');
    await userEvent.click(form.getByRole('button', { name: 'Connect' }));
    await acceptTerms(canvas);
    await waitFor(() => expect(sent).toHaveBeenCalledTimes(2));
    await expect(sent.mock.calls[0]).toEqual([
      'POST /messaging/channels',
      expect.objectContaining({
        platform: 'telegram',
        label: 'Home phone',
        commands: false,
        secrets: { botToken: '1:typed' },
        accepted: true,
      }),
    ]);
    await expect(sent.mock.calls[1]?.[0]).toBe('POST /approvals/K7Q2/choose');
  },
};
