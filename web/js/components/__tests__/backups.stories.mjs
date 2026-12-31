import { expect, spyOn, userEvent, waitFor, within } from 'storybook/test';

import { api, ApiError } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { location } from '../../lib/router.mjs';
import { SystemPage } from '../../pages/system.mjs';
import { resolve } from '../../routes.mjs';
import { ConfirmHost } from '../dialog.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const HOUR = 3_600_000;
const now = Date.now();
const KEY =
  '3f0a9c1d-5b7e2a44-91c0d7e3-0b6f4a18-c2d95e70-7a1b3c4f-e8d20a96-45b1f3c7';
const PREFIXES = [
  'backup',
  'backup',
  'upload',
  'before-restore',
  'before-move',
  'undone',
  'before-restore-wal',
];

/**
 * @param {number} index - How far back
 * @returns {Record<string, unknown>} A listed backup
 */
const backup = index => ({
  id: `${PREFIXES[index % PREFIXES.length]}-20261231T140501Z-${String(index).padStart(6, '0')}`,
  at: now - (index + 1) * 7 * HOUR,
  size: 1_250_000 + index * 3_456_789,
  keyId: index % 9 === 8 ? 'ffffffffffffffff' : '3f0a9c1d5b7e2a44',
  version: '0.3.0',
  current: index % 9 !== 8,
});

const ALL = Array.from({ length: 120 }, (_, index) => backup(index));

const STATUS = {
  lastAt: now - 2 * HOUR,
  failedAt: null,
  key: {
    id: '3f0a9c1d5b7e2a44',
    createdAt: now - 90 * 24 * HOUR,
    shownAt: now,
  },
  restore: null,
};

/**
 * Answers the backup routes for a story.
 *
 * @param {{ status?: object, backups?: object[],
 * refuse?: string }} [server] - The status, the kept backups and what a
 * restore is refused with
 * @returns {() => void} Puts the API back
 */
const answer = ({ status = STATUS, backups = ALL, refuse } = {}) => {
  const get = spyOn(api, 'get').mockImplementation(async path => {
    if (path === '/backups/status') {
      return status;
    }
    if (path.endsWith('/file')) {
      return { blob: new Blob(['sealed']), name: 'vespiary-main.vbak' };
    }
    const cursor = Number(
      new URLSearchParams(path.split('?')[1]).get('cursor') ?? 0
    );
    const end = cursor + 50;

    return {
      backups: backups.slice(cursor, end),
      next: end < backups.length ? String(end) : null,
    };
  });
  const post = spyOn(api, 'post').mockImplementation(async path => {
    if (path.endsWith('/restore') && refuse) {
      throw new ApiError(409, 'E_CONFLICT', refuse);
    }
    if (path === '/backups/key/show') {
      return { id: STATUS.key.id, key: KEY };
    }

    return { backup: backup(0), id: STATUS.key.id };
  });

  return () => {
    get.mockRestore();
    post.mockRestore();
  };
};

/** @type {Meta<typeof SystemPage>} */
export default {
  title: 'System/Backups',
  component: SystemPage,
  render: () =>
    html`<main class="main"><${SystemPage} /></main>
      <${ConfirmHost} />`,
  beforeEach: () => {
    const before = window.location.hash;
    window.history.replaceState(null, '', '#/system?tab=backups');
    window.dispatchEvent(new HashChangeEvent('hashchange'));

    return () => {
      window.history.replaceState(null, '', before || '#/');
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    };
  },
};

/**
 * @param {HTMLElement} root - The story
 * @returns {Promise<void>} Once the rows are there
 */
const listed = async root => {
  await waitFor(() =>
    expect(
      root.querySelectorAll('.backups-table tbody tr th')
    ).not.toHaveLength(0)
  );
};

/** @type {StoryObj<typeof SystemPage>} */
export const Many = {
  beforeEach: () => answer(),
  play: async ({ canvasElement: root }) => {
    await listed(root);
    await expect(root).toHaveTextContent('Backups are made only when you ask.');
    await expect(root).toHaveTextContent('1.2 MiB');
    await expect(root).toHaveTextContent('Kept before a restore');
    await expect(root).toHaveTextContent('Other key');
    const box = root.querySelector('.backups-table');
    await expect(box?.scrollWidth).toBeLessThanOrEqual(box?.clientWidth ?? 0);
  },
};

/** @type {StoryObj<typeof SystemPage>} */
export const NoneYet = {
  beforeEach: () =>
    answer({
      status: { lastAt: null, failedAt: null, key: null, restore: null },
      backups: [],
    }),
  play: async ({ canvasElement: root }) => {
    const canvas = within(root);
    await waitFor(() =>
      expect(canvas.getByText('No backups yet')).toBeVisible()
    );
    await expect(canvas.queryByRole('button', { name: 'Key' })).toBeNull();
  },
};

/** @type {StoryObj<typeof SystemPage>} */
export const NeedsAttention = {
  beforeEach: () =>
    answer({
      status: {
        ...STATUS,
        failedAt: now - HOUR,
        key: { ...STATUS.key, shownAt: null },
        restore: {
          at: now - 3 * HOUR,
          ok: false,
          id: backup(3).id,
          sha256: null,
          by: { actor: 'passkey:laptop', personId: null },
          error: 'the master key does not open what the backup holds',
        },
      },
      backups: ALL.slice(0, 4),
    }),
  play: async ({ canvasElement: root }) => {
    await listed(root);
    await expect(root).toHaveTextContent('The last backup failed');
    await expect(root).toHaveTextContent('Save your backup key');
    await expect(root).toHaveTextContent('the master key does not open');
    await userEvent.click(
      within(root).getByRole('button', { name: 'Save the key' })
    );
    const found = await within(root).findByRole('dialog');
    const dialog = within(found);
    await userEvent.click(dialog.getByRole('button', { name: 'Show key' }));
    await waitFor(() => expect(dialog.getByText(KEY)).toBeVisible());
    await userEvent.click(dialog.getByRole('button', { name: 'Change key' }));
    const confirm = await within(root).findByRole('alertdialog', {
      name: 'Change the backup key?',
    });
    await expect(confirm).toHaveTextContent('open only with the old key');
    await userEvent.click(
      within(confirm).getByRole('button', { name: 'Change key' })
    );
    await waitFor(() =>
      expect(api.post).toHaveBeenCalledWith('/backups/key/change')
    );
  },
};

const REPORT = {
  withoutCredential: ['file remote nas (nas.local)'],
  credentialsNotBack: 1,
  projects: ['web'],
  switchedOff: ['web: pushBranches'],
  mcpAndSkills: 0,
  archivedMemories: 2,
  settings: ['orchestrator.enabled'],
  removedPeople: [],
  removedPasskeys: [],
  held: { approvals: 4, standing: 0, jobs: 2, queues: 1, pools: 0 },
  ended: { sessions: 1, tokens: 3 },
};

/** A restore that worked says what an owner still has to look at. */
export const Restored = {
  beforeEach: () =>
    answer({
      status: {
        ...STATUS,
        restore: {
          at: now - HOUR,
          ok: true,
          id: backup(0).id,
          by: { actor: 'passkey:laptop', personId: null },
          error: null,
          report: REPORT,
        },
      },
      backups: ALL.slice(0, 3),
    }),
  play: async (
    /** @type {{ canvasElement: HTMLElement }} */ { canvasElement: root }
  ) => {
    await listed(root);
    const canvas = within(root);
    await userEvent.click(canvas.getByText('What to check'));
    const found = canvas.getByRole('region', { name: /What to check/ });
    await expect(found).toBeVisible();
    for (const text of [
      'file remote nas (nas.local)',
      '1 saved password or token did not come back.',
      'web: pushBranches',
      '2 notes came back archived.',
      'orchestrator.enabled',
      'Waiting for you: 2 jobs, 1 merge queue.',
      'Ended: 4 approvals, 1 session, 3 tokens.',
    ]) {
      await expect(found).toHaveTextContent(text);
    }
    await expect(found).not.toHaveTextContent('Stopped:');
  },
};

/** A key with a character no header takes is refused on the spot. */
export const UploadWithABadKey = {
  beforeEach: () => answer({ backups: ALL.slice(0, 3) }),
  play: async (
    /** @type {{ canvasElement: HTMLElement }} */ { canvasElement: root }
  ) => {
    await listed(root);
    await userEvent.click(within(root).getByRole('button', { name: 'Upload' }));
    const found = await within(root).findByRole('dialog');
    const dialog = within(found);
    await userEvent.upload(
      dialog.getByLabelText(/Backup file/),
      new File(['sealed'], 'old.vbak')
    );
    await userEvent.type(dialog.getByLabelText(/Its key/), '3f0a\u20135b7e');
    await userEvent.click(dialog.getByRole('button', { name: 'Upload' }));
    await waitFor(() =>
      expect(dialog.getByRole('alert')).toHaveTextContent('not a backup key')
    );
    await expect(api.post).not.toHaveBeenCalled();
  },
};

/** Somebody who manages projects gets the page, not the backups. */
export const NotAnOwner = {
  parameters: {
    rights: { admin: false, actions: ['manage'], projects: null },
  },
  // The address asks for Backups; they get the audit log instead.
  beforeEach: () => {
    const get = spyOn(api, 'get').mockImplementation(async () => ({
      entries: [],
      next: null,
    }));
    const stream = spyOn(api, 'stream').mockImplementation(
      () => /** @type {any} */ ({ addEventListener: () => {}, close: () => {} })
    );

    return () => {
      get.mockRestore();
      stream.mockRestore();
    };
  },
  play: async (
    /** @type {{ canvasElement: HTMLElement }} */ { canvasElement: root }
  ) => {
    const canvas = within(root);
    await waitFor(() =>
      expect(canvas.getByRole('tab', { name: 'Audit log' })).toBeVisible()
    );
    await expect(canvas.queryByRole('tab', { name: 'Backups' })).toBeNull();
    await expect(root.querySelector('.backups-table')).toBeNull();
    await expect(api.get).not.toHaveBeenCalledWith(
      '/backups/status',
      expect.anything()
    );
  },
};

/** A restore that a running job holds up says so, and where to drain. */
export const RestoreRefused = {
  beforeEach: () =>
    answer({
      backups: ALL.slice(0, 9),
      refuse: '2 job(s) are running: let them end or cancel them first',
    }),
  play: async (
    /** @type {{ canvasElement: HTMLElement }} */ { canvasElement: root }
  ) => {
    await listed(root);
    const [first] = within(root).getAllByRole('button', { name: /^Restore/ });
    await userEvent.click(/** @type {HTMLElement} */ (first));
    const found = await within(root).findByRole('dialog');
    const dialog = within(found);
    await expect(dialog.getByRole('link', { name: 'Nodes' })).toHaveAttribute(
      'href',
      '#/nodes'
    );
    for (const said of [
      'review loops',
      'Accounts and file servers stay as they are now',
      "such as models and time limits, are the backup's",
    ]) {
      await expect(found).toHaveTextContent(said);
    }
    await userEvent.click(
      dialog.getByRole('button', { name: 'Restore and restart' })
    );
    await waitFor(() =>
      expect(dialog.getByRole('alert')).toHaveTextContent('are running')
    );
    await expect(api.post).toHaveBeenCalledWith(
      `/backups/${backup(0).id}/restore`,
      {}
    );
  },
};

/** One made with another key asks for it, then says what follows. */
export const RestoreWithItsKey = {
  beforeEach: () => answer({ backups: [backup(8)] }),
  play: async (
    /** @type {{ canvasElement: HTMLElement }} */ { canvasElement: root }
  ) => {
    await listed(root);
    await userEvent.click(
      within(root).getByRole('button', { name: /^Restore/ })
    );
    const found = await within(root).findByRole('dialog');
    const dialog = within(found);
    const go = dialog.getByRole('button', { name: 'Restore and restart' });
    await expect(go).toBeDisabled();
    await userEvent.type(dialog.getByLabelText(/key it was made with/), KEY);
    await userEvent.click(go);
    await waitFor(() =>
      expect(dialog.getByRole('status')).toHaveTextContent('Sign in again')
    );
    await expect(api.post).toHaveBeenCalledWith(
      `/backups/${backup(8).id}/restore`,
      { key: KEY }
    );
  },
};

/** An upload is checked, listed and offered for a restore. */
export const Upload = {
  beforeEach: () => answer({ backups: ALL.slice(0, 3) }),
  play: async (
    /** @type {{ canvasElement: HTMLElement }} */ { canvasElement: root }
  ) => {
    await listed(root);
    await userEvent.click(within(root).getByRole('button', { name: 'Upload' }));
    const found = await within(root).findByRole('dialog');
    const dialog = within(found);
    const file = new File(['sealed'], 'old.vbak');
    await userEvent.upload(dialog.getByLabelText(/Backup file/), file);
    await userEvent.click(dialog.getByRole('button', { name: 'Upload' }));
    await waitFor(() =>
      expect(
        within(root).getByRole('dialog', { name: 'Restore this backup?' })
      ).toBeVisible()
    );
    await expect(api.post).toHaveBeenCalledWith(
      '/backups/upload',
      file,
      undefined
    );
  },
};

/** Download asks the server for the file, and back up now for a new one. */
export const MakeAndDownload = {
  beforeEach: () => answer({ backups: ALL.slice(0, 3) }),
  play: async (
    /** @type {{ canvasElement: HTMLElement }} */ { canvasElement: root }
  ) => {
    await listed(root);
    const clicked = spyOn(
      HTMLAnchorElement.prototype,
      'click'
    ).mockImplementation(() => {});
    const [first] = within(root).getAllByRole('button', { name: /^Download/ });
    await userEvent.click(/** @type {HTMLElement} */ (first));
    await waitFor(() => expect(clicked).toHaveBeenCalled());
    await expect(api.get).toHaveBeenCalledWith(
      `/backups/${backup(0).id}/file`,
      { file: true }
    );
    clicked.mockRestore();
    await userEvent.click(
      within(root).getByRole('button', { name: /Back up now/ })
    );
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/backups'));
  },
};

/** @returns {ReturnType<typeof resolve>['view']} What the address shows */
const Addressed = () => resolve(location.value.path).view;

/** A link to what the page was called opens it, on the same tab. */
export const OldLink = {
  beforeEach: () => {
    const restore = answer({ backups: ALL.slice(0, 3) });
    window.history.replaceState(null, '', '#/security?tab=backups');
    window.dispatchEvent(new HashChangeEvent('hashchange'));

    return restore;
  },
  render: () => html`<main class="main"><${Addressed} /></main>`,
  play: async (
    /** @type {{ canvasElement: HTMLElement }} */ { canvasElement: root }
  ) => {
    await listed(root);
    await expect(window.location.hash).toBe('#/system?tab=backups');
  },
};
