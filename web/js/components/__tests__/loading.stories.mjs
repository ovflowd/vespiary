import { expect, spyOn, userEvent, within } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { authState } from '../../lib/session.mjs';
import { AccountsPanel } from '../../pages/accounts.mjs';
import { SignIn } from '../../pages/accounts/sign-in/dialog.mjs';
import { HistoryView } from '../../pages/approvals/history.mjs';
import { InvitePage } from '../../pages/auth.mjs';
import { ProfilesPanel } from '../../pages/git/profiles-panel.mjs';
import { ProjectsPanel } from '../../pages/git/projects-panel.mjs';
import { GitSignIn } from '../../pages/integrations/overview.mjs';
import { ResultView } from '../../pages/job.mjs';
import { UsageCards } from '../../pages/job/usage-and-load.mjs';
import { MarkdownHelpPage } from '../../pages/markdown-help.mjs';
import { NodeFiles } from '../../pages/nodes/files.mjs';
import { Housekeeping } from '../../pages/nodes/housekeeping.mjs';
import { NodeTunnel } from '../../pages/nodes/tunnel.mjs';
import { NodeUpdatesPanel } from '../../pages/nodes/versions.mjs';
import { PaneSnapshot } from '../../pages/orchestrator/pane-snapshot.mjs';
import { SwitchForm } from '../../pages/orchestrator/switch-form.mjs';
import { ProjectsPage } from '../../pages/projects.mjs';
import { ImportProject } from '../../pages/projects/import-dialog.mjs';
import { PinForm } from '../../pages/projects/pin-form.mjs';
import { RemotesPanel } from '../../pages/projects/remotes-panel.mjs';
import { WritesPanel } from '../../pages/projects/writes-panel.mjs';
import { JobsTable } from '../../pages/queue.mjs';
import { CodexInstances } from '../../pages/runners/kinds/codex-instances.mjs';
import { SectionEditor } from '../../pages/settings/section-editor.mjs';
import { SetupPage } from '../../pages/setup.mjs';
import { AgentsStep } from '../../pages/setup/agents-step.mjs';
import { DoneStep } from '../../pages/setup/done-step.mjs';
import { MessagingStep } from '../../pages/setup/messaging-step.mjs';
import { ProjectStep } from '../../pages/setup/simple-steps.mjs';
import { ProviderAccounts } from '../forms/account-cards.mjs';
import { LoginTool } from '../login-tool.mjs';
import { Empty } from '../ui/empty.mjs';
import { Loaded } from '../ui/loaded.mjs';
import { Spinner } from '../ui/spinner.mjs';
import { restoreSpies } from './restore-spies.mjs';

/** @import { Markup } from '../../types.d.ts' */

export default {
  title: 'Feedback/Loading',
  component: Loaded,
  subcomponents: { Spinner },
  beforeEach: () => {
    const get = spyOn(api, 'get').mockReturnValue(new Promise(() => {}));
    const post = spyOn(api, 'post').mockReturnValue(new Promise(() => {}));
    return restoreSpies(get, post);
  },
};

/**
 * Assert the actual resource boundary before its first response.
 * @param {() => Markup} render - Surface under test
 * @param {string} selector - Expected shape
 * @returns {{ render: () => Markup; play: ({ canvasElement }: { canvasElement: HTMLElement }) => Promise<void> }} The render, htmlelement and canvas element.
 */
const pending = (render, selector) => ({
  render,
  /** @param {{ canvasElement: HTMLElement }} context - Story root */
  play: async ({ canvasElement }) => {
    await expect(canvasElement.querySelector(selector)).toBeVisible();
    await expect(canvasElement.querySelector('.spinner')).toBeNull();
  },
});

export const FileRemotes = pending(
  () => html`<${RemotesPanel} />`,
  '.sk-card.sk-table td:nth-child(5)'
);
export const WriteBacks = pending(
  () => html`<${WritesPanel} />`,
  '.sk-card.sk-table td:nth-child(6)'
);
export const HostKeys = pending(
  () => html`<${PinForm} remote=${{ id: 'remote', host: 'files.example' }} />`,
  '.sk-form'
);
export const Projects = pending(() => html`<${ProjectsPage} />`, '.sk-table');
export const ApprovalHistory = pending(
  () => html`<${HistoryView} state="" />`,
  '.sk-table'
);
export const Accounts = pending(() => html`<${AccountsPanel} />`, '.sk-table');
export const SignInMethods = pending(
  () => html`<${SignIn} account=${{ id: 'claude', provider: 'claude' }} />`,
  '.sk-form'
);
export const Installation = pending(
  () => html`<${LoginTool} id="claude">Continue<//>`,
  '.sk-text'
);
export const Invitation = pending(
  () => html`<${InvitePage} code="invite" />`,
  '.sk-form'
);
export const Tunnel = pending(
  () => html`<${NodeTunnel} node=${{ id: 'worker' }} />`,
  '.sk-list'
);
export const Versions = pending(
  () => html`<${NodeUpdatesPanel} node=${{ id: 'worker' }} />`,
  '.sk-list'
);
export const JobUsage = pending(
  () => html`<${UsageCards} usage=${{}} samples=${{}} />`,
  '.sk-charts .chart'
);
export const SetupAgents = pending(() => html`<${AgentsStep} />`, '.sk-form');
export const SetupMessaging = pending(
  () => html`<${MessagingStep} />`,
  '.sk-form'
);
export const SetupProjects = pending(
  () => html`<${ProjectStep} />`,
  '.sk-list'
);
export const MarkdownHelp = {
  ...pending(() => html`<${MarkdownHelpPage} />`, '.sk-text'),
  beforeEach: () => {
    const fetch = spyOn(globalThis, 'fetch').mockReturnValue(
      new Promise(() => {})
    );
    return () => fetch.mockRestore();
  },
};
export const LoadedStates = {
  render: () =>
    html`<div class="stack">
      <${Loaded} loading=${true} empty=${false} fallback=${null}>never<//>
      <${Loaded}
        empty=${true}
        fallback=${html`<${Empty} title="No jobs yet" />`}
        >never<//
      >
      <${Loaded} empty=${false} fallback=${null}
        ><p>The content, once loaded.</p><//
      >
    </div>`,
};

export const HousekeepingReport = pending(
  () => html`<${Housekeeping} node=${{ id: 'worker' }} selfId="worker" />`,
  '.sk-list'
);
export const SharedFolders = pending(
  () =>
    html`<${NodeFiles}
      node=${{ id: 'worker', capabilities: ['files'] }}
      selfId="worker"
    />`,
  '.sk-list'
);
export const Orchestrator = pending(
  () => html`<${SwitchForm} id="primary" />`,
  '.sk-form'
);
export const Settings = pending(
  () =>
    html`<${SectionEditor}
      section="chat"
      tabs=${{ path: 'chat', schema: { properties: {} } }}
      entry=${{ loading: true }}
    />`,
  '.sk-form'
);
export const Setup = pending(() => html`<${SetupPage} />`, '.sk-form');
export const Work = pending(
  () => html`<${JobsTable} active busy list=${[]} projects=${[]} />`,
  '.sk-table'
);
export const GitProjects = pending(
  () => html`<${ProjectsPanel} loading />`,
  '.sk-table'
);
export const GitProfiles = pending(
  () => html`<${ProfilesPanel} loading />`,
  '.sk-table'
);
export const FirstJob = {
  render: () =>
    html`<${DoneStep} checks=${{ project: true }} skipped=${new Set()} />`,
  /** @param {{ canvasElement: HTMLElement }} context - Story root */
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(
      canvas.getByRole('button', { name: /Queue a first job/ })
    );
    const dialog = await canvas.findByRole('dialog');
    await expect(dialog.querySelector('.sk-form')).toBeVisible();
  },
};

export const JobResult = pending(
  () => html`<${ResultView} jobId="example" finished />`,
  '.sk-text'
);
export const Console = {
  ...pending(
    () =>
      html`<${PaneSnapshot} id="loading-story" item=${{ state: 'working' }} />`,
    '.sk-text'
  ),
  beforeEach: () => {
    const key = 'vespiary.console.person_story.loading-story';
    localStorage.setItem(key, 'open');
    const source = /** @type {EventSource} */ (new EventTarget());
    source.close = () => {};
    const stream = spyOn(api, 'stream').mockReturnValue(source);
    return () => {
      stream.mockRestore();
      localStorage.removeItem(key);
    };
  },
};
export const RemoteFolders = {
  render: () => html`<${ImportProject} />`,
  beforeEach: () => {
    const get = spyOn(api, 'get').mockImplementation(async path => {
      if (path === '/sources/git') {
        return { accounts: [] };
      }
      if (path === '/sources/remotes') {
        return {
          remotes: [
            {
              id: 'files',
              name: 'Shared files',
              kind: 'smb',
              host: 'files.example',
            },
          ],
        };
      }
      return new Promise(() => {});
    });
    return () => get.mockRestore();
  },
  /** @param {{ canvasElement: HTMLElement }} context - Story root */
  play: async ({ canvasElement }) => {
    const option = await within(canvasElement).findByRole('option');
    await userEvent.click(option);
    await expect(canvasElement.querySelector('.sk-list')).toBeVisible();
  },
};

/**
 * @param {string} name - Action that opens the runner dialog
 * @returns {{ render: () => any; play: ({ canvasElement }: { canvasElement: HTMLElement }) => Promise<void> }} A story with the configured Codex fixtures and browser assertions.
 */
const runner = name => ({
  render: () =>
    html`<${CodexInstances}
      pool=${{ name: 'worker', local: true, slots: [{ n: 1, desired: 'running', status: { state: 'running' } }] }}
    />`,
  /** @param {{ canvasElement: HTMLElement }} context - Story root */
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole('button', { name }));
    const dialog = await canvas.findByRole('dialog');
    await expect(dialog.querySelector('.sk-form')).toBeVisible();
  },
});
export const RunnerLogin = runner('Sign in');
export const RunnerPairing = runner('Pair device');

export const ProviderCards = pending(
  () => html`<${ProviderAccounts} />`,
  '.grid .sk-card'
);
export const GitLogin = pending(
  () => html`<${GitSignIn} id="git" />`,
  '.sk-form'
);
export const TestConnection = {
  render: () => html`<${RemotesPanel} />`,
  beforeEach: () => {
    const previous = authState.value;
    authState.value = {
      authenticated: true,
      instance: { name: 'Demo', rpName: 'Demo' },
      setup: { completed: true, codeActive: false },
      session: null,
      user: {
        actor: 'owner',
        via: 'passkey',
        role: 'owner',
        credentialId: null,
        person: null,
        rights: { admin: true, actions: [], projects: null },
      },
    };
    const get = spyOn(api, 'get').mockResolvedValue({
      remotes: [
        {
          id: 'files',
          name: 'Shared files',
          kind: 'smb',
          host: 'files.example',
          user: 'demo',
          root: '/',
          usedBy: [],
        },
      ],
    });
    return () => {
      authState.value = previous;
      get.mockRestore();
    };
  },
  /** @param {{ canvasElement: HTMLElement }} context - Story root */
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const button = await canvas.findByRole('button', {
      name: 'Test Shared files',
    });
    await userEvent.click(button);
    await expect(button).toHaveAttribute('aria-busy', 'true');
    await expect(button.querySelector('.spinner')).toBeVisible();
    await expect(canvas.getByRole('table')).toBeVisible();
  },
};
