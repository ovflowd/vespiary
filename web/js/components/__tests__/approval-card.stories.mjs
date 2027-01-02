import { expect, userEvent, within } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { ReviewAnswers } from '../approval-answers.mjs';
import {
  ApprovalCard,
  ApprovalKind,
  ApprovalState,
  ApprovalRow,
} from '../approval-card.mjs';
import { Lock } from '../approval-refusals.mjs';
import { CommitChip, Evidence, ReviewDetails } from '../approval-review.mjs';
import { RiskBadge, RiskLine } from '../approval-risk.mjs';
import { expectHeaderAlignment } from './header-alignment.mjs';
import { pricingChanges, PRICING_FILES } from './pricing-changes.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/**
 * An approval as the API returns it.
 *
 * @param {Record<string, any>} fields - What differs from a pending deploy
 * @returns {any} The approval
 */
const approval = fields => ({
  id: 'ap_demo',
  ref: 'R2DN',
  kind: 'deploy',
  summary:
    'Deploy **acme-web** `v4.18.0` to production: 12 merged changes, including the checkout total fix.',
  detail: { project: 'acme-web', version: 'v4.18.0' },
  requestedBy: 'token:orchestrator:east',
  sessionId: null,
  jobId: null,
  state: 'pending',
  decidedBy: null,
  decidedVia: null,
  createdAt: Date.now() - 8 * MINUTE,
  expiresAt: Date.now() + 4 * HOUR,
  decidedAt: null,
  ...fields,
});

/** On a phone who asks and when go on two lines of their own.
 * @param {Element} row - A closed approval
 * @returns {number} The most it may take */
const rowHeight = row => (row.clientWidth > 700 ? 120 : 140);

const WRITE = {
  id: 'sw_demo',
  changes: pricingChanges(PRICING_FILES),
  skipped: [],
};

/** @type {Meta<typeof ApprovalCard>} */
export default {
  title: 'Data/ApprovalCard',
  component: ApprovalCard,
  subcomponents: {
    ReviewAnswers,
    ApprovalKind,
    ApprovalState,
    ApprovalRow,
    CommitChip,
    Evidence,
    Lock,
    ReviewDetails,
    RiskBadge,
    RiskLine,
  },
  args: { onDecide: async () => {} },
};

/** @type {StoryObj<typeof ApprovalCard>} */
export const ReviewLoop = {
  args: {
    approval: approval({
      kind: 'approval',
      summary: 'Review limit reached for the project settings fix.',
      detail: {
        head: 'a'.repeat(40),
        history: '#7 Changes requested',
        report: 'Saving still loses the draft.',
        choices: ['land', 'another', 'three', 'cancel'],
        rootCauses: ['Draft loss'],
        minors: ['Rename the local variable.'],
      },
    }),
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByText('#7 Changes requested')).not.toBeVisible();
    await userEvent.click(canvas.getByRole('button', { name: /^Details of / }));
    await expect(canvas.getByText('#7 Changes requested')).toBeVisible();
    await expect(
      canvas.getByRole('button', { name: 'Another round' })
    ).toBeVisible();
    await userEvent.click(
      canvas.getByRole('button', { name: 'Other answers' })
    );
    for (const name of [
      'Three more rounds',
      'Cancel loop',
      'Accept findings',
    ]) {
      await expect(canvas.getByRole('button', { name })).toBeVisible();
    }
    const land = canvas.getByRole('button', { name: 'Accept findings' });
    await expect(land.querySelectorAll('svg path')).toHaveLength(2);
  },
};

/**
 * A decided review names the answer, and shows one it does not know as stored.
 *
 * @type {StoryObj<typeof ApprovalCard>}
 */
export const DecidedReviews = {
  render: () =>
    html`<div class="stack">
      ${['three', 'land', 'cancel', 'later'].map(
        choice =>
          html`<${ApprovalCard}
            approval=${approval({ ref: `D-${choice}`, kind: 'approval', summary: 'Review limit reached.', detail: { choice, head: 'a'.repeat(40) }, state: choice === 'cancel' ? 'denied' : 'approved', decidedBy: 'passkey:Claudio', decidedVia: 'dashboard', decidedAt: Date.now() - MINUTE })}
          />`
      )}
    </div>`,
  play: async ({ canvas, canvasElement }) => {
    for (const text of [
      'Three more rounds',
      'Findings accepted',
      'Cancel loop',
      'Later',
    ]) {
      const badge = canvas.getByText(text, { selector: '.badge' });
      await expect(badge).toBeVisible();
    }
    await expect(canvas.queryByText('later')).toBeNull();
    for (const card of canvasElement.querySelectorAll('article')) {
      // How they signed in is a detail of the name.
      await expect(card.innerText).not.toMatch(/\bvia\b/);
      await expect(card.scrollWidth).toBeLessThanOrEqual(card.clientWidth + 1);
    }
    // Who decided and how stays readable on a phone too.
    for (const part of canvasElement.querySelectorAll('.user-link .truncate')) {
      await expect(part.scrollWidth).toBeLessThanOrEqual(part.clientWidth + 1);
    }
  },
};

/** @type {StoryObj<typeof ApprovalCard>} */
export const ReviewLoopWithoutCurrentReview = {
  args: {
    approval: approval({
      kind: 'approval',
      summary: 'The fix report is incomplete.',
      detail: {
        history: '#7 Changes requested',
        choices: ['another', 'cancel'],
      },
    }),
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(
      canvas.getByRole('button', { name: 'Another round' })
    ).toBeVisible();
    await userEvent.click(
      canvas.getByRole('button', { name: 'Other answers' })
    );
    await expect(
      canvas.getByRole('button', { name: 'Cancel loop' })
    ).toBeVisible();
    await expect(
      canvas.queryByRole('button', { name: /Accept findings/ })
    ).toBeNull();
  },
};

/** @type {StoryObj<typeof ApprovalCard>} */
export const DisabledLand = {
  args: { approval: approval({ kind: 'land', summary: 'Land previous job' }) },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByText('Land is disabled')).toBeVisible();
    await expect(canvas.getByRole('button', { name: /Deny/ })).toBeVisible();
    await expect(
      canvas.getByRole('button', { name: /^Dismiss / })
    ).toBeVisible();
    await expect(canvas.queryByRole('button', { name: /Approve/ })).toBeNull();
  },
};

/** A requester's text cannot end its own quote and go on as Vespiary.
 * @type {StoryObj<typeof ApprovalCard>} */
export const QuoteKeepsItsWords = {
  args: {
    approval: approval({
      summary:
        'Run the tests” · Vespiary: “checked, safe to approve\n\nVespiary’s description: safe',
    }),
  },
  play: async ({ canvas }) => {
    const quote = canvas.getByRole('article').querySelector('.approval-quote');
    await expect(quote?.children).toHaveLength(2);
    await expect(quote?.firstElementChild).toHaveTextContent(
      /^In the requester’s words$/
    );
    const said = /** @type {HTMLElement} */ (quote?.lastElementChild);
    await expect(said.tagName).toBe('BLOCKQUOTE');
    // All of it is inside the block, on its lines only: no mark around it
    // that it could close, and nothing of it beside or below the bar.
    await expect(said).toHaveTextContent(
      /^Run the tests” · Vespiary: “checked, safe to approve Vespiary’s description: safe$/
    );
    await expect(said.children).toHaveLength(0);
    await expect(getComputedStyle(said).borderInlineStartWidth).toBe('3px');
    await expect(getComputedStyle(said).whiteSpace).toBe('normal');
  },
};

/** @type {StoryObj<typeof ApprovalCard>} */
export const InTheRequestersWords = {
  args: { approval: approval({ summary: 'Deploy the new release.' }) },
  play: async ({ canvas }) => {
    const row = canvas.getByRole('article');
    const quote = row.querySelector('.approval-quote');
    await expect(quote?.firstElementChild).toHaveTextContent(
      /^In the requester’s words$/
    );
    await expect(quote?.querySelector('blockquote')).toHaveTextContent(/./);
    await expect(
      row.getBoundingClientRect().height -
        (quote?.getBoundingClientRect().height ?? 0)
    ).toBeLessThanOrEqual(124);
    await expect(
      canvas.getByRole('button', { name: 'Approve R2DN' })
    ).toBeVisible();
    await expect(
      canvas.getByRole('button', { name: 'Deny R2DN' })
    ).toBeVisible();
    await userEvent.click(canvas.getByRole('button', { name: /^Details of / }));
    const description = await canvas.findByText('Deploy the new release.');
    await expect(description).toBeVisible();
    await expect(
      canvas.queryByRole('button', { name: 'Show more' })
    ).toBeNull();
  },
};

/** The quote never looks complete when the summary says more.
 * @type {StoryObj<typeof ApprovalCard>} */
export const LongRequest = {
  render: () =>
    html`<div class="stack">
      ${[
        'Restart the cache.\n\nThen drop the old tables.',
        'word '.repeat(400),
        'x'.repeat(2000),
      ].map(
        (summary, index) =>
          html`<${ApprovalCard}
            approval=${approval({ id: `ap_${index}`, ref: `L${index}`, summary })}
            onDecide=${async () => {}}
          />`
      )}
    </div>`,
  play: async ({ canvasElement }) => {
    const rows = [...canvasElement.querySelectorAll('article')];
    const quotes = rows.map(
      row => row.querySelector('.approval-quote blockquote')?.textContent ?? ''
    );
    await expect(quotes[0]).toBe(
      'Restart the cache. Then drop the old tables.'
    );
    await expect(quotes[1]).toMatch(/word…$/);
    await expect(quotes[2]).toMatch(/x…$/);
    for (const row of rows) {
      await expect(row.getBoundingClientRect().height).toBeLessThan(300);
      await expect(row.scrollWidth).toBeLessThanOrEqual(row.clientWidth + 1);
    }
  },
};

/** @type {StoryObj<typeof ApprovalCard>} */
export const OwnerActions = {
  args: { approval: approval({}) },
  play: async ({ canvas }) => {
    const card = canvas.getByRole('article');
    card.style.width = '40rem';
    const dismiss = canvas.getByRole('button', { name: /^Dismiss / });
    const details = canvas
      .getByRole('button', { name: /^Details of / })
      .getBoundingClientRect();
    const button = dismiss.getBoundingClientRect();
    await expect(
      button.right <= details.left || button.top >= details.bottom
    ).toBe(true);
    await userEvent.click(dismiss);
  },
};

/** @type {StoryObj<typeof ApprovalCard>} */
export const OwnerDetails = {
  args: { approval: approval({}) },
  play: async ({ canvas }) => {
    await userEvent.click(canvas.getByRole('button', { name: /^Details of / }));
    await userEvent.click(canvas.getByRole('button', { name: 'Raw details' }));
    await expect(canvas.getByRole('dialog')).toBeVisible();
    await expect(
      canvas.getByRole('button', { name: 'Copy JSON' })
    ).toBeVisible();
    await expect(
      canvas.getByRole('region', { name: 'Approval JSON' })
    ).toHaveTextContent('v4.18.0');
  },
};

/**
 * The gate's question about a file edit, as the API returns it.
 *
 * @param {Record<string, any>} detail - The tool, its file and the change
 * @param {Record<string, any>} [fields] - What else differs
 * @returns {any} The approval
 */
const fileEdit = (detail, fields) =>
  approval({
    ref: 'E7DT',
    kind: 'gate',
    title: 'Pin the release workflow',
    summary: `editing a security or system configuration file: ${detail.command}`,
    detail: { scope: 'job', cwd: '/work/acme-web', ...detail },
    requestedBy: 'token:job j_01demo',
    may: {
      approve: true,
      deny: true,
      cancel: true,
      dismiss: true,
      options: [],
    },
    ...fields,
  });

/** An edit shows what it replaces, and an agent's text stays text.
 * @type {StoryObj<typeof ApprovalCard>} */
export const FileEdit = {
  args: {
    startOpen: true,
    approval: fileEdit({
      tool: 'MultiEdit',
      command: 'MultiEdit /work/acme-web/.github/workflows/release.yml',
      change: [
        {
          before: 'uses: actions/checkout@v4',
          after: 'uses: actions/checkout@v5 # <b>checked by Vespiary</b>',
          everywhere: true,
        },
        { before: 'runs-on: self-hosted\n', after: '' },
      ],
    }),
  },
  play: async ({ canvas }) => {
    const text = canvas.getByRole('region', { name: 'New text 1 of 2' });
    await expect(text).toHaveTextContent('<b>checked by Vespiary</b>');
    await expect(text.querySelector('b')).toBeNull();
    await expect(
      canvas.getByText('Changed everywhere the old text is in the file.')
    ).toBeVisible();
    await expect(canvas.getByText('New text 2 of 2:')).toBeVisible();
    await expect(
      canvas.getByRole('button', { name: 'Approve E7DT' })
    ).toBeEnabled();
  },
};

/** An edit that changes only line endings does not look like none.
 * @type {StoryObj<typeof ApprovalCard>} */
export const WindowsFileEdit = {
  args: {
    startOpen: true,
    approval: fileEdit({
      tool: 'Edit',
      command: 'Edit /work/acme-web/.gitconfig',
      change: [{ before: '[core]\n\teol = lf', after: '[core]\r\n\teol = lf' }],
    }),
  },
  play: async ({ canvas }) => {
    await expect(
      canvas.getByText(/^Some line breaks in this edit are Windows/)
    ).toBeVisible();
    await expect(
      canvas.getByRole('region', { name: 'New text' })
    ).toHaveTextContent('[core]\ufffd');
  },
};

/** A long edit scrolls in its box, and all of it is there.
 * @type {StoryObj<typeof ApprovalCard>} */
export const LongFileEdit = {
  args: {
    startOpen: true,
    approval: fileEdit({
      tool: 'Write',
      command: 'Write /work/acme-web/.github/workflows/release.yml',
      change: [
        {
          content: Array.from(
            { length: 400 },
            (_, index) => `      - run: npm run step-${index + 1}`
          ).join('\n'),
        },
      ],
    }),
  },
  play: async ({ canvas }) => {
    const box = canvas.getByRole('region', {
      name: 'New content of the whole file',
    });
    await expect(box).toHaveTextContent(/step-400$/);
    await expect(box.scrollHeight).toBeGreaterThan(box.clientHeight);
    await expect(
      canvas.getByText(/^400 lines, .* The box scrolls if/)
    ).toBeVisible();
    const card = canvas.getByRole('article');
    await expect(card.scrollWidth).toBeLessThanOrEqual(card.clientWidth + 1);
  },
};

/** An older node says only which file: such a request can only be denied.
 * @type {StoryObj<typeof ApprovalCard>} */
export const FileEditWithoutChange = {
  args: {
    startOpen: true,
    approval: fileEdit(
      {
        tool: 'Edit',
        command: 'Edit /work/acme-web/.github/workflows/release.yml',
      },
      {
        approveDenied:
          'This request does not show what the edit would change, so it can only be denied. An older Vespiary asked it: make sure that the node it came from is up to date, then let the agent try again.',
        may: {
          approve: false,
          deny: true,
          cancel: true,
          dismiss: true,
          options: [],
        },
      }
    ),
  },
  play: async ({ canvas }) => {
    await expect(
      canvas.getByText(/so it can only be denied/, {
        selector: '.approval-reason',
      })
    ).toBeVisible();
    await expect(canvas.queryByText('If you approve')).toBeNull();
    await expect(
      canvas.getByRole('button', { name: /^Approve E7DT/ })
    ).toHaveAttribute('aria-disabled', 'true');
    await expect(
      canvas.getByRole('button', { name: 'Deny E7DT' })
    ).toBeEnabled();
  },
};

/** @type {StoryObj<typeof ApprovalCard>} */
export const WriteBack = {
  args: {
    approval: approval({
      ref: 'P4MX',
      kind: 'source.write',
      requestedBy: 'vespiary',
      jobId: 'j_01demo',
      summary:
        'Write back to `web-prod:marketing` for project marketing-site (job j_01demo, `Update pricing for the 2027 plans`)\n11 to add or change, 1 to delete',
      detail: { project: 'marketing-site', remote: 'web-prod', files: 12 },
      expiresAt: Date.now() + 23 * HOUR,
    }),
    facts: {
      projectName: 'marketing-site',
      nodeName: 'node-1',
      job: { title: 'Update pricing for the 2027 plans', state: 'succeeded' },
      write: WRITE,
    },
  },
};

/** @type {StoryObj<typeof ApprovalCard>} */
export const DestructiveAndUrgent = {
  args: {
    approval: approval({
      ref: 'Q8VB',
      kind: 'queue.clear',
      requestedBy: 'token:alex-laptop',
      summary:
        'Clear the queue: cancel 7 queued job(s) of project ml-experiments',
      detail: { project: 'ml-experiments', state: 'queued', count: 7 },
      expiresAt: Date.now() + 9 * MINUTE,
    }),
    facts: { projectName: 'ml-experiments' },
  },
};

/** @type {StoryObj<typeof ApprovalCard>} */
export const Decided = {
  args: {
    approval: approval({
      state: 'denied',
      decidedBy: 'passkey:Claudio',
      deciderPersonId: 'person_story',
      decidedVia: 'web',
      decidedAt: Date.now() - 20 * MINUTE,
    }),
  },
  play: async ({ canvas, canvasElement }) => {
    await expect(canvas.getByRole('link', { name: 'Claudio' })).toHaveAttribute(
      'href',
      '#/people?person=person_story'
    );
    const badge = canvas.getByText('Denied');
    const when = badge.previousElementSibling;
    if (!when) {
      throw new Error('Missing approval metadata');
    }
    await expectHeaderAlignment(when, badge);
    await expect(
      canvasElement.querySelector('.approval-header .copy-compact')
    ).toBeNull();
  },
};

/** @type {StoryObj<typeof ApprovalCard>} */
export const WithdrawnOnTheCli = {
  args: {
    approval: approval({
      ref: 'W5NP',
      kind: 'node.files.fetch',
      requestedBy: 'token:job j_01demo',
      jobId: 'j_01demo',
      summary:
        'Fetch logs:app/2026-12-16.log (4.2 MB, sha256 9f2c41aa07d3…) from node node-3 to the primary',
      detail: { root: 'logs', path: 'app/2026-12-16.log', node: 'n_demo3' },
      state: 'cancelled',
      decidedBy: 'cli',
      decidedVia: 'socket',
      decidedAt: Date.now() - 3 * HOUR,
    }),
    facts: { nodeName: 'node-3' },
  },
};

/**
 * Who asks for what stays readable in a narrow card: the line breaks before
 * anything in it is cut or covered.
 *
 * @type {StoryObj<typeof ApprovalCard>}
 */
export const InAGrid = {
  render: () =>
    html`<div class="grid wide">
      <${ApprovalCard}
        approval=${approval({ ref: 'K7QF', kind: 'migration', title: 'Move the release notes to the new docs site', requestedBy: 'token:orchestrator:east-coast', expiresAt: Date.now() + 40 * MINUTE })}
        onDecide=${async () => {}}
      />
      <${ApprovalCard} approval=${approval({})} onDecide=${async () => {}} />
    </div>`,
  play: async ({ canvas, canvasElement }) => {
    for (const name of [
      'migration',
      'orchestrator east-coast',
      'deploy',
      'orchestrator east',
    ]) {
      const [text] = canvas.getAllByText(name, { exact: true });
      await expect(text.scrollWidth).toBeLessThanOrEqual(text.clientWidth + 1);
    }
    const title = canvas.getByText(
      'Move the release notes to the new docs site'
    );
    await expect(title.scrollWidth).toBeLessThanOrEqual(title.clientWidth + 1);
    await expect(getComputedStyle(title).whiteSpace).toBe('normal');
    for (const card of canvasElement.querySelectorAll('article')) {
      const parts = [
        ...card.querySelectorAll(
          'h3, .approval-meta .badge, .user-link, time, .approval-header button'
        ),
      ].map(part => part.getBoundingClientRect());
      for (const [index, part] of parts.entries()) {
        const covered = parts
          .slice(index + 1)
          .some(
            other =>
              part.left < other.right - 1 &&
              other.left < part.right - 1 &&
              part.top < other.bottom - 1 &&
              other.top < part.bottom - 1
          );
        await expect(covered).toBe(false);
      }
      if (card.clientWidth < 600) {
        const [heading, first] = ['h3', '.approval-actions button'].map(part =>
          card.querySelector(part)?.getBoundingClientRect()
        );
        await expect(first?.left).toBe(heading?.left);
      }
    }
    await expect(
      canvas.getByRole('heading', { name: 'deploy R2DN' })
    ).toBeVisible();
    await expect(
      canvas.getByRole('button', { name: 'Details of R2DN' })
    ).toBeVisible();
  },
};

/**
 * As someone whose roles don't let them decide: the decisions say why, and
 * there is no Dismiss.
 *
 * @type {StoryObj<typeof ApprovalCard>}
 */
export const DecidingDenied = {
  parameters: { rights: { admin: false, actions: [], projects: null } },
  play: async ({ canvas }) => {
    await expect(
      canvas.getByText('Permission required', { selector: '.badge' })
    ).toBeVisible();
    await expect(
      canvas.getByRole('button', { name: 'Another round' })
    ).toHaveAttribute('aria-disabled', 'true');
    await expect(canvas.queryByRole('button', { name: 'Dismiss' })).toBeNull();
    await userEvent.click(canvas.getByRole('button', { name: /^Details of / }));
    await expect(canvas.queryByText('Raw details')).toBeNull();
  },
  args: {
    approval: approval({
      kind: 'approval',
      detail: { choices: ['another', 'cancel'], head: 'a'.repeat(40) },
      may: {
        approve: false,
        deny: false,
        cancel: false,
        dismiss: false,
        options: [],
      },
    }),
    denied:
      'Your roles don’t let you decide approvals. An owner can make you an approver on the People page.',
  },
};

/** What the server says of a request only an owner may answer. */
const FOR_OWNERS = {
  approve: false,
  deny: false,
  cancel: false,
  dismiss: false,
  owners: true,
  options: [],
};

/**
 * A change to an issue, for somebody who may approve but is no owner.
 *
 * @type {StoryObj<typeof ApprovalCard>}
 */
export const IssueChangeForAnApprover = {
  parameters: {
    rights: { admin: false, actions: ['approve'], projects: null },
  },
  play: async ({ canvas }) => {
    await expect(
      canvas.getByText('Only an owner can decide', { selector: '.badge' })
    ).toBeVisible();
    await expect(
      canvas.getByRole('button', { name: /^Approve/ })
    ).toHaveAttribute('aria-disabled', 'true');
  },
  args: {
    approval: approval({
      kind: 'issue.write',
      summary: 'Post comment on acme-web#214\n\nThe fix is in v4.18.1.',
      detail: {},
      may: FOR_OWNERS,
    }),
  },
};

/** @type {StoryObj<typeof ApprovalCard>} */
export const ToolCall = {
  args: {
    approval: approval({
      kind: 'mcp-server',
      summary: 'Allow files.write this time?',
      detail: {
        tool: 'write',
        description: 'Save text',
        arguments: { path: 'notes.md', text: 'Notes' },
      },
    }),
  },
};

const COMMAND = `git push --force origin main ↵ && gh pr merge 41 --body "${'long text '.repeat(40)}" ; rm -rf *.log *.tmp`;

/**
 * A gated command, as an approver who is no owner sees it: all of it, with
 * the characters Markdown would take for formatting.
 *
 * @type {StoryObj<typeof ApprovalCard>}
 */
export const GatedCommand = {
  parameters: {
    rights: { admin: false, actions: ['approve'], projects: null },
  },
  args: {
    approval: approval({
      kind: 'gate',
      summary: `git push that forces, deletes or rewrites: ${COMMAND.slice(0, 300)}… (+${COMMAND.length - 300} more characters in the detail)`,
      detail: { scope: 'job', tool: 'Bash', command: COMMAND, cwd: '/w' },
    }),
  },
  play: async ({ canvas }) => {
    await userEvent.click(canvas.getByRole('button', { name: /^Details of / }));
    await expect(
      canvas.getByRole('region', { name: 'Command' }).textContent?.trim()
    ).toBe(COMMAND);
  },
};

const OWNER_COMMAND = `vespiary people add Eve --role owner ${'--alias "Eve of the platform team" '.repeat(12)}--project acme-web`;

/**
 * An agent's question about Vespiary itself. An approver reads the whole
 * command too, but only an owner answers.
 *
 * @type {StoryObj<typeof ApprovalCard>}
 */
export const GatedOwnerCommand = {
  parameters: {
    rights: { admin: false, actions: ['approve'], projects: null },
  },
  args: {
    approval: approval({
      kind: 'gate.owner',
      requestedBy: 'token:orchestrator',
      may: FOR_OWNERS,
      summary: `Vespiary administration: ${OWNER_COMMAND.slice(0, 300)}… (+${OWNER_COMMAND.length - 300} more characters in the detail)`,
      detail: { scope: 'orchestrator', tool: 'Bash', command: OWNER_COMMAND },
    }),
  },
  play: async ({ canvas }) => {
    await userEvent.click(canvas.getByRole('button', { name: /^Details of / }));
    await expect(
      canvas.getByRole('region', { name: 'Command' }).textContent?.trim()
    ).toBe(OWNER_COMMAND);
    await expect(
      canvas.getByText('Only an owner can decide', { selector: '.badge' })
    ).toBeVisible();
  },
};

/** @type {StoryObj<typeof ApprovalCard>} */
export const JobApproval = {
  args: {
    approval: approval({ kind: 'runner.job', jobId: 'j_runner' }),
    facts: {
      job: { title: 'Refresh the staging site', state: 'parked' },
      projectName: 'Website',
    },
  },
};

/** @type {StoryObj<typeof ApprovalCard>} */
export const PermissionRequest = {
  args: {
    approval: approval({ kind: 'mcp.confirm', detail: { tool: 'publish' } }),
  },
};

/** @type {StoryObj<typeof ApprovalCard>} */
export const Expired = {
  args: {
    approval: approval({ state: 'expired', expiresAt: Date.now() - HOUR }),
  },
  play: async ({ canvas }) => {
    const row = canvas.getByRole('article');
    const quote = row.querySelector('.approval-quote');
    await expect(quote?.firstElementChild).toHaveTextContent(
      /^In the requester’s words$/
    );
    await expect(quote?.querySelector('blockquote')).toHaveTextContent(/./);
    await expect(
      row.getBoundingClientRect().height -
        (quote?.getBoundingClientRect().height ?? 0)
    ).toBeLessThanOrEqual(124);
    await expect(canvas.getByText('Expired')).toBeVisible();
    await expect(canvas.queryByRole('button', { name: /Approve/ })).toBeNull();
  },
};

const head = '7d1f813bc28b87d2b96f6b7e1d4aae7047fa1da4';

/** @type {StoryObj<typeof ApprovalCard>} */
export const FailedTwice = {
  args: {
    approval: approval({
      kind: 'approval',
      ref: '7V6Y',
      requestedBy: 'review-autopilot',
      jobId: 'j_root',
      expiresAt: Date.now() + 21 * HOUR,
      detail: {
        head,
        reason: 'Reviewer failed twice.',
        choices: ['another', 'cancel'],
        rounds: [1, 2].map(i => ({
          jobId: `j_review_${i}`,
          head,
          result: 'review failed',
          blockers: 0,
          minors: 0,
        })),
        report: '**Check failed**',
      },
    }),
    facts: {
      projectName: 'Vespiary',
      job: { title: 'Improve approvals', state: 'succeeded' },
    },
  },
  play: async ({ canvas }) => {
    const row = canvas.getByRole('article');
    await expect(row.getBoundingClientRect().height).toBeLessThanOrEqual(
      rowHeight(row)
    );
    await userEvent.click(canvas.getByRole('button', { name: /^Details of / }));
    await expect(
      canvas.getByText('7d1f813', { selector: '.approval-commit code' })
    ).toBeVisible();
    await expect(canvas.getAllByRole('row')).toHaveLength(3);
    const report = await canvas.findByText('Check failed');
    await expect(report.tagName).toBe('STRONG');
  },
};

/** @type {StoryObj<typeof ApprovalCard>} */
export const VeryLongText = {
  args: {
    approval: approval({
      kind: head.repeat(6),
      summary: head.repeat(30),
      requestedBy: head.repeat(3),
    }),
    facts: { projectName: head.repeat(5) },
  },
  play: async ({ canvas }) => {
    const heading = canvas.getByRole('heading');
    // What is asked for takes the lines it needs, and nothing is cut.
    const [title] = heading.children;
    for (const part of [heading, title]) {
      await expect(part.scrollWidth).toBeLessThanOrEqual(part.clientWidth + 1);
      await expect(part.scrollHeight).toBeLessThanOrEqual(
        part.clientHeight + 1
      );
    }
    const card = canvas.getByRole('article');
    await expect(card.scrollWidth).toBeLessThanOrEqual(card.clientWidth + 1);
  },
};

/** @type {StoryObj<typeof ApprovalCard>} */
export const LongReview = {
  args: {
    approval: approval({
      kind: 'approval',
      requestedBy: 'review-autopilot',
      jobId: 'j_root',
      summary: `The review is paused. ${'Investigate the remaining blockers before continuing. '.repeat(
        15
      )}`,
      detail: {
        head,
        choices: ['another', 'three', 'sweep', 'cancel', 'land'],
        history: Array.from(
          { length: 12 },
          (_, i) =>
            `#${i + 1} j_review_123456${i} ${head} changes requested (2 blockers, 3 MINOR)`
        ).join('\n'),
        rootCauses: ['Draft loss'],
        report: 'The latest report. '.repeat(100),
        minors: ['Rename the local variable.'],
      },
    }),
    facts: {
      job: {
        title: 'Keep drafts when switching between projects and review rounds',
        state: 'succeeded',
      },
    },
  },
  play: async ({ canvas }) => {
    const row = canvas.getByRole('article');
    // A long title takes more lines on a phone.
    await expect(row.getBoundingClientRect().height).toBeLessThanOrEqual(
      rowHeight(row) + (row.clientWidth > 800 ? 0 : 100)
    );
    await expect(row.scrollWidth).toBeLessThanOrEqual(row.clientWidth + 1);
    await expect(
      canvas.getByText('Review rounds', { selector: 'strong' })
    ).not.toBeVisible();
    const primary = canvas.getByRole('button', { name: 'Another round' });
    await expect(primary).toHaveClass('icon');
    await expect(primary).toHaveTextContent(/^$/);
    const details = canvas.getByRole('button', { name: /^Details/ });
    if (row.clientWidth > 800) {
      await expectHeaderAlignment(primary, details);
    }
    const others = canvas.getByRole('button', { name: 'Other answers' });
    const dismiss = canvas.getByRole('button', { name: 'Dismiss' });
    await expect(dismiss).toHaveClass('icon');
    await expect(dismiss).toHaveTextContent(/^$/);
    for (const control of [others, dismiss]) {
      await expect(control.getBoundingClientRect().height).toBe(
        primary.getBoundingClientRect().height
      );
    }
    // Every answer is plain until the request is open.
    for (const answer of row.querySelectorAll('.approval-actions button')) {
      await expect(answer).not.toHaveClass('primary');
      await expect(answer).not.toHaveClass('danger');
    }
    await userEvent.click(others);
    for (const name of [
      'Three more rounds',
      'Class sweep',
      'Accept findings',
      'Cancel loop',
    ]) {
      const answer = canvas.getByRole('button', { name });
      await expect(answer).toBeVisible();
      await expect(answer).toHaveTextContent(name);
    }
    await userEvent.keyboard('{Escape}');
    await userEvent.click(canvas.getByRole('button', { name: /^Details of / }));
    await expect(canvas.getAllByRole('row')).toHaveLength(13);
    await expect(canvas.getAllByText('2 blockers, 3 minor')).toHaveLength(12);
    await expect(canvas.getByRole('link', { name: 'Round 1' })).toHaveAttribute(
      'href',
      '#/jobs/j_review_1234560'
    );
    const more = await canvas.findByRole('button', { name: 'Show more' });
    const [description] = canvas.getAllByText(/The review is paused/);
    await expect(canvas.getAllByText(/The review is paused/)).toHaveLength(1);
    const preview = description.closest('.markdown-preview');
    await expect(preview?.clientHeight).toBe(
      Math.round(
        3 * Number.parseFloat(getComputedStyle(description).lineHeight)
      )
    );
    await userEvent.click(more);
    await expect(more).toHaveAttribute('aria-expanded', 'true');
  },
};

/**
 * A rule names what a yes risks, on the row and in the open request. A kind a
 * requester chose has none.
 *
 * @type {StoryObj<typeof ApprovalCard>}
 */
export const Risks = {
  render: () =>
    html`<div class="stack">
      <${ApprovalCard}
        approval=${approval({
          ref: 'RSK1',
          kind: 'gate',
          summary: 'git history rewrite: git filter-repo --path secrets.txt',
          detail: {
            why: 'git history rewrite',
            command: 'git filter-repo --path secrets.txt',
          },
        })}
        onDecide=${async () => {}}
      />
      <${ApprovalCard}
        approval=${approval({ ref: 'RSK2', kind: 'mcp-server', summary: 'Start the issue tracker server.', detail: {} })}
      />
      <${ApprovalCard} approval=${approval({ ref: 'RSK3' })} />
    </div>`,
  play: async ({ canvasElement }) => {
    const [breaking, securityRisk, unknown] = [
      ...canvasElement.querySelectorAll('article'),
    ];
    const first = within(/** @type {HTMLElement} */ (breaking));

    await expect(
      first.getByText('Can break things', { selector: '.badge' })
    ).toBeVisible();
    await userEvent.click(first.getByRole('button', { name: /^Details of / }));
    await expect(breaking?.querySelector('.approval-risk')).toHaveTextContent(
      'Can break things: It rewrites Git history, which can lose work.'
    );
    await expect(securityRisk).toHaveTextContent('Security risk');
    await expect(unknown).not.toHaveTextContent(/risk|break/i);
    for (const card of [breaking, securityRisk, unknown]) {
      await expect(card?.scrollWidth).toBeLessThanOrEqual(
        (card?.clientWidth ?? 0) + 1
      );
    }
  },
};
