import { useState } from 'preact/hooks';
import { expect, fn, userEvent, waitFor, within } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { IntegrationCatalogue } from '../../pages/integrations/picker.mjs';
import {
  AccountCards,
  AddAccount,
  ProviderAccounts,
} from '../forms/account-cards.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const ACCOUNTS = [
  {
    id: 'a1',
    provider: 'claude',
    label: 'Personal',
    authKind: 'cli_login',
    enabled: true,
    secret: { set: false },
    lastVerifiedAt: Date.now() - 60_000,
    lastError: null,
  },
  {
    id: 'a2',
    provider: 'codex',
    label: 'Work',
    authKind: 'cli_login',
    enabled: true,
    secret: { set: false },
    lastUsedAt: null,
    lastError: null,
  },
  {
    id: 'a3',
    provider: 'claude',
    label: 'Claude Code API key',
    authKind: 'api_key',
    enabled: true,
    secret: { set: true },
    lastUsedAt: null,
    lastError: null,
  },
];

const KINDS = [
  {
    group: 'agent',
    kind: 'claude',
    label: 'Claude Code',
    add: 'vespiary accounts add claude',
  },
  { group: 'agent', kind: 'codex', label: 'OpenAI Codex' },
  {
    group: 'agent',
    kind: 'perplexity',
    label: 'Perplexity',
    add: 'vespiary accounts add perplexity --api-key -',
    signIn: false,
  },
];

/** @type {Meta<typeof AccountCards>} */
export default {
  title: 'Forms/AccountCards',
  component: AccountCards,
  subcomponents: { AddAccount, ProviderAccounts },
  args: { accounts: ACCOUNTS, reload: fn(), onSignIn: fn() },
  beforeEach: () => {
    const real = globalThis.fetch;
    globalThis.fetch = async input => {
      const url = String(input);
      if (url.endsWith('/api/v1/accounts')) {
        return Response.json({ accounts: ACCOUNTS });
      }

      if (url.endsWith('/api/v1/integrations/kinds')) {
        return Response.json({ kinds: KINDS });
      }

      return url.endsWith('/api/v1/integrations')
        ? Response.json({ integrations: [] })
        : real(input);
    };

    return () => {
      globalThis.fetch = real;
    };
  },
  render: args =>
    html`<div class="stack">
      <${AccountCards} ...${args} />
      <${AddAccount} count=${args.accounts.length} onDone=${() => {}} />
    </div>`,
};

/**
 * The accounts there already, each saying where it stands; the form for a
 * new one waits behind a button, and its label suggestion clashes with none.
 *
 * @type {StoryObj<typeof AccountCards>}
 */
export const Existing = {
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getAllByRole('listitem')).toHaveLength(3);
    await expect(canvas.getAllByText('Needs sign-in')).toHaveLength(1);
    // The icon says nothing the line below the name does not.
    await expect(
      canvas.getByRole('heading', { name: 'Personal' })
    ).toBeVisible();
    await expect(canvas.getByText('Claude Code · CLI sign-in')).toBeVisible();
    await expect(canvasElement.querySelector('[tabindex="0"]')).toBeNull();
    await userEvent.click(
      canvas.getByRole('button', {
        name: 'Sign in to Work',
      })
    );
    await expect(args.onSignIn).toHaveBeenCalledWith(ACCOUNTS[1]);
    await expect(canvas.queryByLabelText('Label')).not.toBeInTheDocument();

    await userEvent.click(
      canvas.getByRole('button', { name: 'Add another account' })
    );
    const label = await canvas.findByLabelText('Label');
    await expect(label).toHaveValue('');
    await waitFor(() =>
      expect(label).toHaveAttribute('placeholder', 'Claude Code API key 2')
    );
  },
};

/**
 * No account yet: the form is open from the start.
 *
 * @type {StoryObj<typeof AccountCards>}
 */
export const None = {
  args: { accounts: [] },
  play: async ({ canvasElement }) => {
    await expect(
      within(canvasElement).getByRole('heading', { name: 'Add an account' })
    ).toBeVisible();
  },
};

/**
 * The first account shows up while the form for it is being filled in: the
 * form and what was typed stay.
 *
 * @type {StoryObj<typeof AccountCards>}
 */
export const FirstAccountAddedElsewhere = {
  render: () => {
    const [count, change] = useState(0);
    return html`<div class="stack">
      <button type="button" onClick=${() => change(1)}>
        Add one elsewhere
      </button>
      <${AddAccount} count=${count} onDone=${() => {}} />
    </div>`;
  },
  play: async ({ canvas }) => {
    const label = await canvas.findByLabelText('Label');
    await userEvent.type(label, 'Mine');
    await userEvent.click(canvas.getByText('Add one elsewhere'));
    await canvas.findByRole('heading', { name: 'Add another account' });
    await expect(canvas.getByLabelText('Label')).toHaveValue('Mine');
  },
};

/**
 * Integrations → Add → Claude Code: the Claude accounts there already come
 * first, the Codex one is left out, and the form waits behind a button.
 *
 * @type {StoryObj<typeof AccountCards>}
 */
export const AddingAnAgent = {
  render: () => html`<${IntegrationCatalogue} id="claude" />`,
  play: async ({ canvasElement }) => {
    const body = within(canvasElement.ownerDocument.body);
    const claude = await body.findByRole('button', { name: 'Add Claude Code' });
    await userEvent.click(claude);
    const cards = await body.findByRole('list', { name: 'Accounts' });
    await expect(within(cards).getAllByRole('listitem')).toHaveLength(2);
    await expect(body.queryByLabelText('Label')).not.toBeInTheDocument();
    await expect(
      body.getByRole('button', { name: 'Add another account' })
    ).toBeVisible();
  },
};

/** @type {StoryObj<typeof AccountCards>} */
export const PerplexityKey = {
  render: () => html`<${IntegrationCatalogue} id="perplexity" />`,
  play: async ({ canvasElement }) => {
    const body = within(canvasElement.ownerDocument.body);
    const add = await body.findByRole('button', { name: 'Add Perplexity' });
    await expect(
      body.getByRole('link', { name: 'Create key' })
    ).toHaveAttribute('href', 'https://console.perplexity.ai/project/keys');
    await userEvent.click(add);
    const dialog = within(
      body.getByRole('dialog', { name: 'Connect Perplexity' })
    );
    const createKey = await dialog.findByRole('link', { name: 'Create key' });
    await expect(createKey).toBeVisible();
    await expect(dialog.getByLabelText(/^API key/)).toHaveAttribute(
      'type',
      'password'
    );
    await expect(dialog.getByText(/billed separately/)).toBeVisible();
    await expect(
      dialog.queryByRole('button', { name: 'Sign in' })
    ).not.toBeInTheDocument();
  },
};
