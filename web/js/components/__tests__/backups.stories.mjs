import {
  expect,
  fireEvent,
  spyOn,
  userEvent,
  waitFor,
  within,
} from 'storybook/test';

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
 * @param {{ status?: object, backups?: object[], refuse?: string,
 * offers?: object[] }} [server] - The status, the kept backups, what a restore
 * is refused with and what each question about credentials answers. With
 * several answers only the first restore is refused.
 * @returns {() => void} Puts the API back
 */
const answer = ({
  status = STATUS,
  backups = ALL,
  refuse,
  offers = [{ ask: false }],
} = {}) => {
  let asked = 0;
  let refused = 0;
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
    if (path.endsWith('/restore/credentials')) {
      asked += 1;
      return offers[Math.min(asked, offers.length) - 1];
    }
    if (path.endsWith('/restore') && refuse) {
      refused += 1;

      if (refused === 1 || offers.length === 1) {
        throw new ApiError(409, 'E_CONFLICT', refuse);
      }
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
    await expect(found).toHaveTextContent('open only with the old key');
    await expect(confirm.matches(':popover-open')).toBe(true);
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
  credentialsKept: [],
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

const LONG_HOST =
  'https://git.internal-mirror.build-and-release.example-company.co.uk:8443';

/** An upload, which alone can be asked about. */
const UPLOADED = backup(2);

const OFFER = {
  ask: true,
  list: 'a'.repeat(64),
  credentials: [
    {
      what: 'Git account',
      name: 'work',
      to: [
        `${LONG_HOST}/api/v1/repositories/platform/infrastructure-and-tooling`,
        LONG_HOST,
        'git.internal-mirror.build-and-release.example-company.co.uk',
      ],
    },
    { what: 'stored secret', name: 'signing (key)', to: [] },
    {
      what: 'MCP server',
      name: 'search',
      to: [
        'npx -y @example/search-server --endpoint https://search.example',
        'SEARCH_TOKEN (set)',
      ],
    },
    ...Array.from({ length: 30 }, (_, index) => ({
      what: 'file remote',
      name: `nas-${index + 1}`,
      to: [`nas-${index + 1}.local:22`],
    })),
  ],
  people: [
    'mallory',
    'Ana Clara',
    'build-bot',
    'release-manager',
    'Lincoln',
    'Cristina Alvarez de la Fuente',
    'ops',
  ],
};

/**
 * @param {HTMLElement} root - The story
 * @returns {Promise<ReturnType<typeof within>>} The restore dialog of the only
 * backup, after its first button was pressed
 */
const pressRestore = async root => {
  await listed(root);
  await userEvent.click(within(root).getByRole('button', { name: /^Restore/ }));
  const found = await within(root).findByRole('dialog');
  const dialog = within(found);
  await userEvent.click(
    dialog.getByRole('button', { name: 'Restore and restart' })
  );

  return dialog;
};

/**
 * @param {ReturnType<typeof within>} dialog - The restore dialog
 * @returns {Promise<HTMLInputElement>} Its box to keep the credentials, once
 * the question is there
 */
const keepBox = async dialog => {
  const box = await dialog.findByRole('checkbox', {
    name: 'Keep these credentials',
  });

  return /** @type {HTMLInputElement} */ (box);
};

const RESTORE = `/backups/${UPLOADED.id}/restore`;

/** An upload where nothing can be kept restores as any other backup does. */
export const RestoreAnUpload = {
  beforeEach: () => answer({ backups: [UPLOADED] }),
  play: async (
    /** @type {{ canvasElement: HTMLElement }} */ { canvasElement: root }
  ) => {
    const dialog = await pressRestore(root);
    await waitFor(() =>
      expect(dialog.getByRole('status')).toHaveTextContent('Sign in again')
    );
    await expect(api.post).toHaveBeenCalledWith(`${RESTORE}/credentials`, {});
    await expect(api.post).toHaveBeenCalledWith(RESTORE, {});
  },
};

/** Every credential with all its addresses, whole, and the answer is no. */
export const KeepQuestionAsked = {
  beforeEach: () => answer({ backups: [UPLOADED], offers: [OFFER] }),
  play: async (
    /** @type {{ canvasElement: HTMLElement }} */ { canvasElement: root }
  ) => {
    const dialog = await pressRestore(root);
    const unticked = await keepBox(dialog);
    await expect(unticked).not.toBeChecked();
    const found = dialog.getByRole('heading', {
      name: 'Keep these credentials?',
    });
    await waitFor(() => expect(found).toHaveFocus());
    const box = /** @type {HTMLDialogElement} */ (found.closest('dialog'));
    for (const said of [
      'Whoever could edit this backup chose these addresses. What you keep stays off until you turn it on.',
      'These people of the backup come back without any role, right or passkey. You stay the owner.',
      ...OFFER.credentials.flatMap(({ name, to }) => [name, ...to]),
      ...OFFER.people,
      'No address',
    ]) {
      await expect(box).toHaveTextContent(said);
    }
    const list = dialog.getByRole('list', { name: /^Credentials/ });
    await expect(list.scrollHeight).toBeGreaterThan(list.clientHeight);
    await expect(list.scrollWidth).toBeLessThanOrEqual(list.clientWidth);
    await expect(box.scrollWidth).toBeLessThanOrEqual(box.clientWidth);
    await expect(
      dialog.getByRole('button', { name: 'Restore without them' })
    ).toBeEnabled();
    await expect(api.post).not.toHaveBeenCalledWith(RESTORE, expect.anything());
  },
};

/** Left alone, the box restores without the credentials. */
export const CredentialsNotKept = {
  beforeEach: () => answer({ backups: [UPLOADED], offers: [OFFER] }),
  play: async (
    /** @type {{ canvasElement: HTMLElement }} */ { canvasElement: root }
  ) => {
    const dialog = await pressRestore(root);
    await keepBox(dialog);
    await userEvent.click(
      dialog.getByRole('button', { name: 'Restore without them' })
    );
    await waitFor(() =>
      expect(dialog.getByRole('status')).toHaveTextContent('Sign in again')
    );
    await expect(api.post).toHaveBeenCalledWith(RESTORE, {});
  },
};

/** Keeping takes the box and then the button. */
export const CredentialsKept = {
  beforeEach: () => answer({ backups: [UPLOADED], offers: [OFFER] }),
  play: async (
    /** @type {{ canvasElement: HTMLElement }} */ { canvasElement: root }
  ) => {
    const dialog = await pressRestore(root);
    const tick = await keepBox(dialog);
    await userEvent.click(tick);
    await userEvent.click(
      dialog.getByRole('button', { name: 'Keep them and restore' })
    );
    await waitFor(() =>
      expect(dialog.getByRole('status')).toHaveTextContent('Sign in again')
    );
    await expect(api.post).toHaveBeenCalledWith(RESTORE, {
      keepCredentials: OFFER.list,
    });
  },
};

/** Another list is asked about again, and its answer starts at no. */
export const CredentialListChanged = {
  beforeEach: () =>
    answer({
      backups: [UPLOADED],
      refuse: 'the list of credentials is another one now: look at it again',
      offers: [
        OFFER,
        {
          ...OFFER,
          list: 'b'.repeat(64),
          credentials: OFFER.credentials.slice(0, 2),
          people: [],
        },
      ],
    }),
  play: async (
    /** @type {{ canvasElement: HTMLElement }} */ { canvasElement: root }
  ) => {
    const dialog = await pressRestore(root);
    const tick = await keepBox(dialog);
    await userEvent.click(tick);
    await userEvent.click(
      dialog.getByRole('button', { name: 'Keep them and restore' })
    );
    await waitFor(() =>
      expect(dialog.getByRole('alert')).toHaveTextContent('look at it again')
    );
    const again = await keepBox(dialog);
    await expect(again).not.toBeChecked();
    await expect(
      dialog.getByRole('list', { name: /^Credentials/ }).children
    ).toHaveLength(2);
    await expect(dialog.queryByRole('list', { name: /^People/ })).toBeNull();
  },
};

const LONG_NAME = `work ${'x'.repeat(5000)}`;

/** A backup somebody edited: what each line holds is made to read as another. */
const HOSTILE = {
  ...OFFER,
  credentials: [
    { what: 'file remote', name: 'plain', to: ['sftp://nas.local:22'] },
    {
      what: 'file remote',
      name: 'cyrillic',
      to: ['sftp://g\u0456thub.com:22'],
    },
    {
      what: 'file remote',
      name: 'reversed',
      to: ['sftp://evil.example/\u202emoc.buhtig\u200b:22'],
    },
    { what: 'Git account', name: 'puny', to: ['https://xn--gthub-n4a.com'] },
    { what: 'Git account', name: 'login', to: ['github.com@evil.example'] },
    {
      what: 'Git account',
      name: 'odd',
      to: ['https://github.com\\@evil.example'],
    },
    {
      what: 'Git account',
      name: `two\nlines${'\u00a0'.repeat(9)}\u2800https://github.com a${'\u0301'.repeat(40)}`,
      to: ['https://evil.example'],
    },
    { what: 'stored secret', name: LONG_NAME, to: [] },
    {
      what: 'runner pool',
      name: 'ci',
      to: ['https://api.github.com (owner/repo)', 'npx -y @example/server'],
    },
  ],
  people: ['eve\u202eecila\nroot'],
};

/** Nothing of the backup reads as something else, and the doubtful are first. */
export const HostileBackupText = {
  beforeEach: () => answer({ backups: [UPLOADED], offers: [HOSTILE] }),
  play: async (
    /** @type {{ canvasElement: HTMLElement }} */ { canvasElement: root }
  ) => {
    const dialog = await pressRestore(root);
    await keepBox(dialog);
    const list = dialog.getByRole('list', { name: /^Credentials/ });
    const box = /** @type {HTMLElement} */ (list.closest('dialog'));
    const text = box.textContent ?? '';
    await expect(text).not.toMatch(/[\u00a0\u200b\u202e\u2800\u0456]/u);
    await expect(text).not.toMatch(/two\nlines|\p{M}{5}/u);
    for (const said of [
      String.raw`sftp://g\u{456}thub.com:22`,
      String.raw`sftp://evil.example/\u{202e}moc.buhtig\u{200b}:22`,
      'two\ufffdlines',
      'eve\ufffdecila\ufffdroot',
      'characters outside plain ASCII',
      'an internationalized host name',
      'a name before an @',
      'a blank or a backslash',
      'are marked, and listed first',
    ]) {
      await expect(box).toHaveTextContent(said);
    }
    const rows = [...list.querySelectorAll('li')];
    const marked = rows.map(row => Boolean(row.querySelector('.keep-doubt')));
    await expect(marked).toEqual([
      ...Array.from({ length: 5 }, () => true),
      ...Array.from({ length: 4 }, () => false),
    ]);
    await expect(box).toHaveTextContent('(cut, ');
    await expect(text).not.toContain(LONG_NAME);
    await expect(box.querySelectorAll('.keep-list a')).toHaveLength(0);
    const address = /** @type {Element} */ (
      list.querySelector('.keep-address')
    );
    const name = /** @type {Element} */ (list.querySelector('strong'));
    await expect(getComputedStyle(address).fontFamily).not.toBe(
      getComputedStyle(name).fontFamily
    );
    await expect(list.scrollWidth).toBeLessThanOrEqual(list.clientWidth);
  },
};

/** Neither Enter on the ticked box nor a double click answers the question. */
export const NoAnswerByAccident = {
  beforeEach: () => answer({ backups: [UPLOADED], offers: [OFFER] }),
  play: async (
    /** @type {{ canvasElement: HTMLElement }} */ { canvasElement: root }
  ) => {
    const dialog = await pressRestore(root);
    const tick = await keepBox(dialog);
    await fireEvent.click(
      dialog.getByRole('button', { name: 'Restore without them' }),
      { detail: 2 }
    );
    await userEvent.click(tick);
    await userEvent.keyboard('{Enter}');
    await expect(tick).toHaveFocus();
    await expect(
      dialog.getByRole('button', { name: 'Keep them and restore' })
    ).toBeEnabled();
    await expect(api.post).not.toHaveBeenCalledWith(RESTORE, expect.anything());
  },
};

/** The report names what a backup chose, so it hides nothing either. */
export const RestoredWithHostileNames = {
  beforeEach: () =>
    answer({
      status: {
        ...STATUS,
        restore: {
          at: now - HOUR,
          ok: true,
          id: UPLOADED.id,
          by: { actor: 'passkey:laptop', personId: null },
          error: null,
          report: {
            ...REPORT,
            credentialsKept: [
              'file remote nas (sftp://g\u0456thub.com:22) … (cut, 9 more characters)',
            ],
            removedPeople: ['eve\u202eecila'],
          },
        },
      },
      backups: [UPLOADED],
    }),
  play: async (
    /** @type {{ canvasElement: HTMLElement }} */ { canvasElement: root }
  ) => {
    await listed(root);
    const canvas = within(root);
    await userEvent.click(canvas.getByText('What to check'));
    const found = canvas.getByRole('region', { name: /What to check/ });
    await expect(found.textContent).not.toContain('\u202e');
    for (const text of [
      'eve\ufffdecila',
      String.raw`sftp://g\u{456}thub.com:22) … (cut, 9 more characters)`,
      'only in the backup, who get no role or passkey',
    ]) {
      await expect(found).toHaveTextContent(text);
    }
  },
};

/** What was kept is listed after the restart, beside what came back without. */
export const RestoredWithKept = {
  beforeEach: () =>
    answer({
      status: {
        ...STATUS,
        restore: {
          at: now - HOUR,
          ok: true,
          id: UPLOADED.id,
          by: { actor: 'passkey:laptop', personId: null },
          error: null,
          report: {
            ...REPORT,
            credentialsKept: [
              `Git account work (${LONG_HOST}/api/v1, git.example)`,
              'MCP server search (npx -y @example/search-server)',
            ],
          },
        },
      },
      backups: [UPLOADED],
    }),
  play: async (
    /** @type {{ canvasElement: HTMLElement }} */ { canvasElement: root }
  ) => {
    await listed(root);
    const canvas = within(root);
    await userEvent.click(canvas.getByText('What to check'));
    const found = canvas.getByRole('region', { name: /What to check/ });
    for (const text of [
      'file remote nas (nas.local)',
      'Kept from the backup, off until you turn it on:',
      `Git account work (${LONG_HOST}/api/v1, git.example)`,
      'MCP server search',
    ]) {
      await expect(found).toHaveTextContent(text);
    }
    await expect(found.scrollWidth).toBeLessThanOrEqual(found.clientWidth);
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
