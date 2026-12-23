import { expect, spyOn, userEvent, waitFor, within } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import {
  loadRequestReplyDraft,
  requestReplyDraftKey,
  saveRequestReplyDraft,
} from '../../lib/request-reply-drafts.mjs';
import { authState } from '../../lib/session.mjs';
import { AuditTable } from '../../pages/security/audit-panel.mjs';
import { RecentDecisions } from '../../pages/security/gate-panel.mjs';
import { SessionsPanel } from '../../pages/security/sessions-panel.mjs';
import { TokensPanel } from '../../pages/security/tokens-panel.mjs';
import { ConfirmHost } from '../dialog.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const job = 'j_01ma4x5v3pxxekvtdmf97q';
const account = 'ga_01ma4vwaqy1aedmm20x7gp';
const project = 'p_01ma4vwaqy1aedmm20x7gp';
const entry = {
  at: Date.now(),
  via: 'api',
  actor: `job:${job}`,
  target: account,
  action: 'git.grant',
  data: {
    projectId: project,
    purpose: 'Publish release notes '.repeat(15).trim(),
    extra: 42,
  },
};

/** @type {Meta<typeof AuditTable>} */
export default {
  title: 'Security/AuditLog',
  component: AuditTable,
  beforeEach: () => {
    const get = spyOn(api, 'get').mockResolvedValue({
      jobs: [{ id: job, title: 'Build release' }],
      accounts: [{ id: account, label: 'Release bot' }],
      projects: [
        {
          id: project,
          name: 'Public API',
          sourceKind: 'git',
          source: 'git@github.com:org/api.git',
        },
      ],
    });
    return () => get.mockRestore();
  },
  args: {
    entries: [entry],
  },
};

/**
 * Check both phone and desktop card boundaries.
 *
 * @param {{canvasElement: HTMLElement}} context - The rendered story
 */
const fits = async ({ canvasElement }) => {
  const table = within(canvasElement).getByRole('table');
  const headers = within(table).getAllByRole('columnheader');
  for (const row of table.querySelectorAll('tbody tr')) {
    await expect(row.querySelectorAll('[data-label]')).toHaveLength(
      headers.length
    );
    await expect(getComputedStyle(row).display).toMatch(
      window.innerWidth < 600 ? /^(grid|flex)$/ : /^table-row$/
    );
  }
  for (const box of canvasElement.querySelectorAll(
    '.people-table, .security-table, .data-cell'
  )) {
    await expect(box.scrollWidth).toBeLessThanOrEqual(box.clientWidth);
  }
};

/** @type {StoryObj<typeof AuditTable>} */
export const LongData = {
  play: async context => {
    await fits(context);
    const root = context.canvasElement;
    await expect(root.querySelectorAll('.data-cell .badge')).toHaveLength(2);
    await waitFor(() =>
      expect(root.querySelector('.badge')).toHaveTextContent('Public API')
    );
    await expect(
      root.querySelector('.badge ~ .badge')
    ).toHaveAccessibleDescription(entry.data.purpose);
    await waitFor(() =>
      expect(root.querySelector(`a[href="#/jobs/${job}"]`)).toHaveTextContent(
        'Build release'
      )
    );
    await expect(
      root.querySelector('a[href="#/integrations/git"]')
    ).toHaveTextContent('Release bot');
  },
};

/** @type {StoryObj<typeof AuditTable>} */
export const QueueReferences = {
  args: {
    entries: ['job.enqueue', 'job.rerun', 'other'].map(action => ({
      ...entry,
      actor: 'admin',
      target: null,
      action,
      data: { project, rerunOf: job },
    })),
  },
  play: async ({ canvasElement: root }) => {
    const cells = root.querySelectorAll('.data-cell');
    await waitFor(() => expect(cells[1]).toHaveTextContent('Build release'));
    await waitFor(() => expect(cells[0]).toHaveTextContent('Public API'));
    await expect(cells[1]).toHaveTextContent('Public API');
    // An id without a name stays in the details.
    await expect(root.innerText).not.toContain(job);
    await expect(root.innerText).not.toContain(project);
    await expect(root).toHaveTextContent('Queued a job');
  },
};

/** @type {StoryObj<typeof AuditTable>} */
export const LongAction = {
  args: {
    entries: [
      entry,
      {
        ...entry,
        action: `orchestrator.configuration.${'updated'.repeat(10)}`,
      },
    ],
  },
  play: async context => {
    await fits(context);
    // Which record it was is in the details.
    await expect(context.canvasElement.innerText).not.toContain(account);
    for (const code of context.canvasElement.querySelectorAll('code')) {
      await expect(getComputedStyle(code).whiteSpace).toBe('nowrap');
    }
  },
};

/** @type {StoryObj<typeof AuditTable>} */
export const UnresolvedOnPhone = {
  globals: { viewport: { value: 'small' } },
  args: {
    entries: [
      {
        ...entry,
        actor: 'job:j_01ma4x5v3pxxekvtdmf97r',
        target: 'ga_01ma4vwaqy1aedmm20x7gp',
      },
    ],
  },
  play: async context => {
    await fits(context);
    const actor = 'job:j_01ma4x5v3pxxekvtdmf97r';
    await expect(
      context.canvasElement.querySelector('.user-link')
    ).not.toHaveTextContent(actor);
    await expect(
      context.canvasElement.querySelector('.user-link')
    ).toHaveTextContent('A job');
  },
};

const posing = ['the orchestrator', 'Olivia Owner', 'Vespiary'].map(
  (title, i) => ({ id: `j_01ma4x5v3pxxekvtdmf9${i}a`, title })
);

/**
 * A job's title is free text. Who did something names it as a job, in the row
 * and in the details, so it never reads as the orchestrator or a person.
 *
 * @type {StoryObj<typeof AuditTable>}
 */
export const JobsNamedLikeOthers = {
  beforeEach: () => {
    const get = spyOn(api, 'get').mockResolvedValue({ jobs: posing });
    return () => get.mockRestore();
  },
  args: {
    entries: [
      { ...entry, id: 'au_0', via: 'token', actor: 'token:orchestrator' },
      ...posing.map((posed, i) => ({
        ...entry,
        id: `au_${i + 1}`,
        via: 'token',
        actor: `job:${posed.id}`,
        action: 'git.sign',
      })),
    ],
  },
  play: async ({ canvasElement: root }) => {
    const who = () =>
      [...root.querySelectorAll('[data-label="Who"] .truncate')].map(
        cell => cell.textContent
      );
    await waitFor(() =>
      expect(who()).toEqual([
        'the orchestrator',
        'Job “the orchestrator”',
        'Job “Olivia Owner”',
        'Job “Vespiary”',
      ])
    );
    await expect(root.querySelector('[data-label="Who"] a')).toHaveAttribute(
      'href',
      `#/jobs/${posing[0].id}`
    );
    const [, details] = within(root).getAllByRole('button', {
      name: /Details of/,
    });
    await userEvent.click(details);
    const dialog = await within(root).findByRole('dialog');
    await waitFor(() =>
      expect(within(dialog).getByRole('link')).toHaveTextContent(
        /^Job “the orchestrator”$/
      )
    );
    await expect(dialog).toHaveTextContent(`(job:${posing[0].id}) via token`);
  },
};

/** @type {StoryObj<typeof AuditTable>} */
export const ArbitraryLabels = {
  args: {
    entries: [
      entry,
      ...[`token:${job}`, `token:job ${job}`, `person:${job}`, job].map(
        actor => ({
          ...entry,
          actor,
          target: job,
          data: { label: job, projectId: job },
        })
      ),
    ],
  },
  play: async ({ canvasElement: root }) => {
    await waitFor(() => expect(root).toHaveTextContent('Build release'));
    await expect(root.querySelectorAll('a')).toHaveLength(3);
    await expect(
      root.querySelector(`a[href="#/projects?project=${project}"]`)
    ).toHaveTextContent('Public API');
    for (const row of Array.from(root.querySelectorAll('tbody tr')).slice(1)) {
      await expect(row.querySelector('a')).toBeNull();
      await expect(row).not.toHaveTextContent('Build release');
      await expect(row.querySelector('.badge')).toBeNull();
    }
  },
};

/** @type {StoryObj<typeof AuditTable>} */
export const RawEvidence = {
  args: { entries: [{ ...entry, data: null }] },
  play: async ({ canvasElement: root }) => {
    await waitFor(() => expect(root).toHaveTextContent('Release bot'));
    await expect(root.querySelector('.user-link')).toHaveAccessibleDescription(
      new RegExp(entry.actor)
    );

    await expect(root.innerText).not.toContain(account);
    // The details below hold the recorded id. The row has only its name.
    const accountLink = root.querySelector('a[href="#/integrations/git"]');
    await expect(accountLink).not.toHaveAccessibleDescription();
    const copy = spyOn(navigator.clipboard, 'writeText').mockResolvedValue(
      undefined
    );
    try {
      await userEvent.click(
        within(root).getByRole('button', { name: /Details of/ })
      );
      const dialog = await within(root).findByRole('dialog');
      await expect(dialog).toHaveTextContent(entry.actor);
      await expect(dialog).toHaveTextContent(account);
      await userEvent.click(
        within(dialog).getByRole('button', { name: 'Copy JSON' })
      );
      await expect(JSON.parse(copy.mock.calls[0][0])).toMatchObject({
        actor: entry.actor,
        target: account,
        data: null,
      });
    } finally {
      copy.mockRestore();
    }
  },
};

/**
 * A decision names a job that made it as a job, whatever its title.
 *
 * @type {StoryObj<typeof AuditTable>}
 */
export const GateDecidedByAJob = {
  render: () => html`<${RecentDecisions} />`,
  beforeEach: () => {
    const get = spyOn(api, 'get').mockResolvedValue({
      jobs: posing,
      entries: [
        {
          scope: `job:${job}`,
          by: `job:${posing[0].id}`,
          t: new Date().toISOString(),
          decision: 'allow',
          approval: 'approved',
          cmd: 'echo',
          why: 'test',
        },
      ],
    });
    return () => get.mockRestore();
  },
  play: async ({ canvasElement: root }) => {
    const decision = await waitFor(() => {
      const cell = root.querySelector('tbody [data-label="Decision"]');
      expect(cell).toHaveTextContent('approved by Job “the orchestrator”');
      return cell;
    });
    await expect(decision?.querySelector('a')).toHaveAttribute(
      'href',
      `#/jobs/${posing[0].id}`
    );
  },
};

/** @type {StoryObj<typeof AuditTable>} */
export const MalformedGate = {
  render: () => html`<${RecentDecisions} />`,
  beforeEach: () => {
    const get = spyOn(api, 'get').mockResolvedValue({
      entries: ['j_\ud800', 'r_\ud800', 'job:j_\ud800', 'job:r_\ud800'].map(
        value => ({
          scope: value,
          by: value,
          t: new Date().toISOString(),
          decision: 'allow',
          approval: 'approved',
          cmd: 'echo',
          why: 'test',
        })
      ),
    });
    return () => get.mockRestore();
  },
  play: async ({ canvasElement: root }) => {
    await waitFor(() =>
      expect(root.querySelectorAll('tbody [data-label="Scope"]')).toHaveLength(
        4
      )
    );
    await fits({ canvasElement: root });
    await expect(root.querySelectorAll('a')).toHaveLength(0);
    for (const row of root.querySelectorAll('tbody tr')) {
      await expect(row.querySelector('[data-label="Scope"]')).toHaveTextContent(
        '\ud800'
      );
      await expect(
        row.querySelector('[data-label="Decision"]')
      ).toHaveTextContent('\ud800');
    }
  },
};

const request = 'r_01ma4x5v3pxxekvtdmf97q';

/** @type {StoryObj<typeof AuditTable>} */
export const CompleteIds = {
  args: {
    entries: [
      job,
      request,
      'j_\ud800',
      'r_\ud800',
      `${job}/`,
      `${request}i`,
    ].map(target => ({
      ...entry,
      actor: 'cli',
      action: target.startsWith('j_') ? 'job.cancel' : 'request.close',
      target,
    })),
  },
  play: async ({ canvasElement: root }) => {
    const targets = root.querySelectorAll('[data-label="Target"] a');
    await expect(targets).toHaveLength(2);
    await expect(targets[0]).toHaveAttribute('href', `#/jobs/${job}`);
    await expect(targets[1]).toHaveAttribute('href', `#/requests/${request}`);
  },
};

/** @type {StoryObj<typeof AuditTable>} */
export const TokenCreators = {
  render: () => html`<${TokensPanel} />`,
  beforeEach: () => {
    const token = { role: 'admin', scope: null, createdAt: entry.at };
    const get = spyOn(api, 'get').mockResolvedValue({
      tokens: [
        { ...token, id: 't_1', label: 'deploys', createdBy: 'Ana Pereira' },
        { ...token, id: 't_2', label: 'laptop', createdBy: 'cli' },
        {
          ...token,
          id: 't_3',
          label: 'runner arm/1',
          role: 'runner',
          scope: 'runner:rn_1/1',
          createdBy: null,
        },
        { ...token, id: 't_4', label: 'gpu', role: 'node', createdBy: null },
        { ...token, id: 't_5', label: 'grafana', createdBy: null },
        {
          ...token,
          id: 't_6',
          label: 'old',
          revoked: true,
          createdBy: null,
        },
      ],
    });
    return () => get.mockRestore();
  },
  play: async ({ canvasElement: root }) => {
    await waitFor(() => expect(root).toHaveTextContent('by Ana Pereira'));
    await fits({ canvasElement: root });
    if (window.innerWidth < 600) {
      for (const row of root.querySelectorAll('tbody tr')) {
        await expect(row.getBoundingClientRect().height).toBeLessThan(120);
      }
    }
    const cells = [...root.querySelectorAll('[data-label="Created"]')];
    await expect(cells[1]).toHaveTextContent('by the CLI');
    await expect(
      cells.map(cell => cell.textContent?.includes('Unknown'))
    ).toEqual([false, false, false, false, true, false]);
    await expect(within(root).getByText('Unknown')).toHaveTextContent(
      'Unknown, Made before Vespiary recorded who creates tokens. Revoke it if nobody needs it.'
    );
  },
};

/** @type {StoryObj<typeof AuditTable>} */
export const ScopedTokens = {
  render: () => html`<${TokensPanel} />`,
  beforeEach: () => {
    const get = spyOn(api, 'get').mockResolvedValue({
      tokens: [null, `job:${job}`].map((scope, index) => ({
        id: `t_01ma4x5v3pxxekvtdmf97${index}`,
        role: 'agent',
        label: `job ${job}`,
        scope,
        createdAt: entry.at,
      })),
      jobs: [{ id: job, title: 'Build release' }],
    });
    return () => get.mockRestore();
  },
  play: async ({ canvasElement: root }) => {
    await waitFor(() => expect(root).toHaveTextContent('Build release'));
    await fits({ canvasElement: root });
    const rows = root.querySelectorAll('tbody tr');
    await expect(rows[0]).not.toHaveTextContent('Build release');
    await expect(rows[0]).toHaveTextContent(`job ${job}`);
    await expect(rows[1]).not.toHaveTextContent(job);
    for (const [index, row] of rows.entries()) {
      const id = `t_01ma4x5v3pxxekvtdmf97${index}`;

      await expect(/** @type {HTMLElement} */ (row).innerText).not.toContain(
        id
      );
      await expect(row.querySelector('.actions-cell')).toHaveAttribute(
        'data-label',
        'Actions'
      );
    }
  },
};

/** @type {StoryObj<typeof AuditTable>} */
export const People = {
  beforeEach: () => {
    const get = spyOn(api, 'get').mockResolvedValue({
      people: [{ id: `pe_${job.slice(2)}`, name: 'Rae', roles: ['owner'] }],
    });
    return () => get.mockRestore();
  },
  args: {
    entries: [
      {
        ...entry,
        action: 'auth.login',
        actor: 'passkey:Laptop',
        actorPersonId: `pe_${job.slice(2)}`,
        via: 'web',
        target: null,
        data: {},
      },
    ],
  },
  play: async ({ canvas }) => {
    const link = await canvas.findByRole('link', { name: 'Rae' });
    await expect(link).toHaveAttribute(
      'href',
      `#/people?person=pe_${job.slice(2)}`
    );
    await expect(link).toHaveAccessibleDescription(/owner · Passkey: Laptop/);
  },
};

/** @type {StoryObj<typeof AuditTable>} */
export const DuplicatePeople = {
  render: () => html`<${SessionsPanel} />`,
  beforeEach: () => {
    const get = spyOn(api, 'get').mockResolvedValue({
      people: [0, 1].map(index => ({
        id: `pe_01ma4x5v3pxxekvtdmf97${index}`,
        name: 'Alex',
        roles: ['member'],
      })),
      sessions: [0, 1].map(index => ({
        id: `session-${index}`,
        person: { id: `pe_01ma4x5v3pxxekvtdmf97${index}`, name: 'Alex' },
        label: 'Laptop',
        lastSeenAt: entry.at,
        expiresAt: entry.at,
      })),
    });
    return () => get.mockRestore();
  },
  play: async ({ canvasElement: root }) => {
    await waitFor(() =>
      expect(root.querySelectorAll('tbody tr')).toHaveLength(2)
    );
    await fits({ canvasElement: root });
    for (const [index, row] of root.querySelectorAll('tbody tr').entries()) {
      await expect(row).toHaveTextContent('Alex');
      const id = `pe_01ma4x5v3pxxekvtdmf97${index}`;

      await expect(/** @type {HTMLElement} */ (row).innerText).not.toContain(
        id
      );
      await waitFor(() =>
        expect(row.querySelector('th a')).toHaveAttribute(
          'href',
          `#/people?person=${id}`
        )
      );
      await expect(row.querySelector('.actions-cell')).toHaveAttribute(
        'data-label',
        'Actions'
      );
    }
  },
};

/**
 * Exercises the session-ending actions against a saved reply.
 * @param {'Sign out' | 'Sign out everywhere'} action - Button label
 * @returns {StoryObj<typeof AuditTable>} The session action story
 */
const signOutWithDraft = action => ({
  render: () => html`<${SessionsPanel} /><${ConfirmHost} />`,
  beforeEach: () => {
    const previous = authState.value;
    const key = requestReplyDraftKey('person', 'request');
    const get = spyOn(api, 'get').mockImplementation(async path =>
      path === '/auth/sessions'
        ? { sessions: [{ id: 'current', current: true, expiresAt: entry.at }] }
        : { authenticated: false }
    );
    const del = spyOn(api, 'del').mockResolvedValue({});
    const post = spyOn(api, 'post').mockResolvedValue({});
    saveRequestReplyDraft(key, { text: 'Discard this reply', close: true });
    return () => {
      sessionStorage.removeItem(key);
      authState.value = previous;
      get.mockRestore();
      del.mockRestore();
      post.mockRestore();
    };
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const button = await canvas.findByRole('button', {
      name: new RegExp(`^${action}$`),
    });
    await userEvent.click(button);
    if (action === 'Sign out everywhere') {
      const dialog = within(document.body).getByRole('alertdialog');
      await userEvent.click(
        within(dialog).getByRole('button', { name: action })
      );
    }
    await waitFor(() =>
      expect(
        loadRequestReplyDraft(requestReplyDraftKey('person', 'request'))
      ).toBeUndefined()
    );
  },
});

export const CurrentSessionSignOut = signOutWithDraft('Sign out');
export const EverywhereSignOut = signOutWithDraft('Sign out everywhere');

/** @type {StoryObj<typeof AuditTable>} */
export const ForbiddenLookup = {
  beforeEach: () => {
    const get = spyOn(api, 'get').mockImplementation(async path => {
      if (path.startsWith('/jobs?')) {
        throw new Error('Forbidden');
      }
      if (path === '/git/accounts') {
        return { accounts: [{ id: account, label: 'Release bot' }] };
      }
      if (path === '/projects') {
        return { projects: [] };
      }
      throw new Error(`Unexpected GET ${path}`);
    });
    return () => get.mockRestore();
  },
  play: async ({ canvasElement: root }) => {
    await waitFor(() => expect(root).toHaveTextContent('Release bot'));
    const link = root.querySelector(`a[href="#/jobs/${job}"]`);
    await expect(link).toHaveTextContent('A job');
    await expect(link).toHaveAccessibleDescription(new RegExp(entry.actor));
  },
};

/** The details keep the id of the passkey.
 * @type {StoryObj<typeof AuditTable>} */
export const PasskeyTarget = {
  args: {
    entries: [
      {
        ...entry,
        actor: 'passkey:Laptop',
        action: 'auth.passkey.add',
        target: 'kQ3vN8xWm2ZbT7yLr5pHs9dGf4jCe6aU1oIiEwRtYuA',
        data: { label: 'Phone', person: 'Jordan' },
      },
    ],
  },
  play: async ({ canvasElement: root }) => {
    await expect(root.querySelector('[data-label="Target"]')).toHaveTextContent(
      /^Phone$/
    );
    await expect(root.innerText).not.toContain('kQ3vN8');
  },
};
