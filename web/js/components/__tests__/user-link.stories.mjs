import { expect, mocked, spyOn, userEvent, waitFor } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { Timeline } from '../../pages/integrations/activity.mjs';
import { CommentList } from '../../pages/job/comments.mjs';
import { BoardCard } from '../../pages/orchestrator/board-card.mjs';
import { ProfilePage } from '../../pages/profile.mjs';
import { SectionEditor } from '../../pages/settings/section-editor.mjs';
import { ChildList } from '../child-list.mjs';
import { ProfileIdentities } from '../people/identities.mjs';
import { RelationEvents } from '../relations.mjs';
import { IdentityChip, UserLink } from '../user-link.mjs';

/** @import { Markup } from '../../types.d.ts' */
/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const person = {
  id: 'pe_01ma4x5v3pxxekvtdmf97q',
  name: 'Rae Kim',
  roles: ['approver'],
  identities: {},
};
const path = `#/people?person=${person.id}`;

/** @type {Meta<typeof UserLink>} */
export default {
  title: 'Data/UserLink',
  component: UserLink,
  subcomponents: { IdentityChip, ProfileIdentities },
  beforeEach: () => {
    const get = spyOn(api, 'get').mockResolvedValue({ people: [person] });
    return () => get.mockRestore();
  },
};

/** @type {StoryObj<typeof UserLink>} */
export const Linked = {
  render: () =>
    html`<p>
      <${UserLink} personId=${person.id} actor="passkey:Laptop" />
      approved a request from
      <${UserLink} personId=${person.id} via="discord:demo" />
    </p>`,
  play: async ({ canvas }) => {
    await waitFor(() =>
      expect(canvas.getAllByRole('link', { name: person.name })).toHaveLength(2)
    );
    const [web, chat] = canvas.getAllByRole('link');
    await expect(api.get).toHaveBeenCalledTimes(1);
    await expect(web).toHaveAttribute('href', path);
    await expect(web.textContent).toBe(person.name);
    web.focus();
    await expect(web).toHaveAccessibleDescription('approver · Passkey: Laptop');
    await expect(chat).toHaveAccessibleDescription(/approver · via Discord/);
  },
};

/** @type {StoryObj<typeof UserLink>} */
export const Removed = {
  args: { name: person.name, personId: 'pe_01ma4x5v3pxxekvtdmf97r' },
  play: async ({ canvas }) => {
    await waitFor(() => expect(api.get).toHaveBeenCalledTimes(1));
    await expect(canvas.getByText(person.name)).toBeVisible();
    await expect(canvas.queryByRole('link')).toBeNull();
  },
};

/** @type {StoryObj<typeof UserLink>} */
export const Restricted = {
  parameters: { rights: { admin: false, actions: [], projects: [] } },
  args: {
    name: person.name,
    personId: person.id,
    ip: '192.0.2.1',
    location: 'Berlin',
  },
  play: async ({ canvas }) => {
    await expect(canvas.getByText(person.name)).toBeVisible();
    await expect(canvas.queryByRole('link')).toBeNull();
    await expect(
      canvas.getByText(person.name).parentElement
    ).not.toHaveAccessibleDescription(/192|Berlin/);
    await expect(api.get).not.toHaveBeenCalled();
  },
};

/** @type {StoryObj<typeof UserLink>} */
export const Labels = {
  render: () =>
    html`<p><${UserLink} actor=${`token:${person.id}`} /></p>
      <p><${UserLink} actor=${`passkey:${person.id}`} /></p>
      <p><${UserLink} name=${person.name} /></p>
      <p><${UserLink} actor="token:service" personId=${person.id} /></p>`,
  play: async ({ canvas }) => {
    await expect(
      canvas.getAllByText(person.id, { selector: '.truncate' })
    ).toHaveLength(2);
    await expect(canvas.queryByRole('link')).toBeNull();
    await expect(api.get).not.toHaveBeenCalled();
  },
};

/** @type {StoryObj<typeof UserLink>} */
export const Unavailable = {
  beforeEach: () => {
    const get = spyOn(api, 'get').mockRejectedValue(new Error('Unavailable'));
    return () => get.mockRestore();
  },
  args: { name: person.name, personId: person.id },
  play: Removed.play,
};

/** @type {StoryObj<typeof UserLink>} */
export const Historical = {
  args: { actor: 'local-model' },
  play: async ({ canvas }) => {
    await expect(canvas.getByText('local-model')).toBeVisible();
    await expect(canvas.queryByRole('link')).toBeNull();
  },
};

/** @type {StoryObj<typeof UserLink>} */
export const Person = {
  args: { personId: person.id },
  play: async ({ canvas, canvasElement }) => {
    const author = await canvas.findByRole('link', { name: person.name });
    await expect(author).toHaveAttribute('href', path);
    await expect(canvas.queryByRole('button')).toBeNull();
    await expect(canvasElement.querySelector('.avatar, svg')).toBeNull();
  },
};

const jobId = 'j_01ma4x5v3pxxekvtdmf97r';

/** @type {StoryObj<typeof UserLink>} */
export const Jobs = {
  beforeEach: () => {
    const get = spyOn(api, 'get').mockResolvedValue({
      jobs: [{ id: jobId, title: 'Fix round 2: Speed up the package build' }],
    });
    return () => get.mockRestore();
  },
  render: () =>
    html`<div class="stack">
      ${[`token:job ${jobId}`, `job:${jobId}`, 'job:j_01ma4x5v3pxxekvtdmf97q', 'token:t_01ma4x5v3pxxekvtdmf97r', 'token=[redacted]', 'token:orchestrator'].map(actor => html`<div><${UserLink} actor=${actor} /></div>`)}
    </div>`,
  play: async ({ canvas, canvasElement }) => {
    // A title is marked as a job's: it could be anyone's name.
    const links = await canvas.findAllByRole('link', {
      name: 'Job “Speed up the package build”',
    });
    await expect(links).toHaveLength(2);
    await expect(links[0]).toHaveAttribute('href', `#/jobs/${jobId}`);
    await expect(canvasElement.innerText).not.toMatch(/[jt]_0|redacted/);
    await expect(canvas.getByText('A job')).toBeVisible();
    await expect(canvas.getAllByText('a token')).toHaveLength(2);
    // Every chip of a view shares one request.
    const lookups = mocked(api.get).mock.calls.filter(([url]) =>
      url.startsWith('/jobs?')
    );
    await expect(lookups).toHaveLength(1);
  },
};

const posing = ['the orchestrator', 'Vespiary', 'Claudio Wunder'].map(
  (title, i) => ({ id: `j_01ma4x5v3pxxekvtdmf9${i}a`, title })
);

/**
 * A job's title is chosen by whoever queued it. It is shown as the name of a
 * job, so it never reads as the orchestrator, Vespiary or a person.
 *
 * @type {StoryObj<typeof UserLink>}
 */
export const JobsNamedLikeOthers = {
  beforeEach: () => {
    const get = spyOn(api, 'get').mockResolvedValue({ jobs: posing });
    return () => get.mockRestore();
  },
  render: () =>
    html`<div class="stack">
      ${['token:orchestrator', 'vespiary', ...posing.map(job => `token:job ${job.id}`)].map(actor => html`<div>Asked by <${UserLink} actor=${actor} /></div>`)}
    </div>`,
  play: async ({ canvas, canvasElement }) => {
    await canvas.findByRole('link', { name: 'Job “the orchestrator”' });
    await expect(
      [...canvasElement.querySelectorAll('.user-link .truncate')].map(
        chip => chip.textContent
      )
    ).toEqual([
      'the orchestrator',
      'Vespiary',
      'Job “the orchestrator”',
      'Job “Vespiary”',
      'Job “Claudio Wunder”',
    ]);
  },
};

/** @type {StoryObj<typeof UserLink>} */
export const ChosenNames = {
  render: () =>
    html`<div class="stack">
      ${['token:orchestrator', 'token:orchestrator:east', 'token:oauth:the orchestrator (mcp_abc)', 'token:Vespiary', 'token:ops'].map(actor => html`<div><${UserLink} actor=${actor} /></div>`)}
    </div>`,
  play: async ({ canvasElement }) => {
    const chips = [...canvasElement.querySelectorAll('.user-link')];
    await expect(
      chips.map(chip => chip.querySelector('.truncate')?.textContent)
    ).toEqual([
      'the orchestrator',
      'orchestrator east',
      'the MCP client “the orchestrator”',
      'the token “Vespiary”',
      'ops',
    ]);
    // The icon and the words say it all, so there is nothing to look up.
    await expect(chips[0]).not.toHaveAttribute('tabindex');
    await expect(chips[1]).not.toHaveAttribute('tabindex');
    await expect(chips[2]).toHaveAccessibleDescription(
      'Token: oauth:the orchestrator (mcp_abc)'
    );
  },
};

const related = {
  id: jobId,
  jobId,
  title: 'Check the drafts',
  state: 'succeeded',
  type: 'parent',
  provider: 'codex',
  model: 'large',
  reason: 'Split the work',
  createdAt: 1700000000000,
};
const byJob = `token:job ${jobId}`;
/** Every other view that shows an actor, by its heading.
 * @type {[string, () => Markup][]}
 */
const views = [
  [
    'Related jobs',
    () =>
      html`<${ChildList}
        job=${{ ...related, id: 'j_root', relatedJobs: [{ ...related, createdBy: byJob, actor: byJob }] }}
        reload=${() => {}}
      />`,
  ],
  [
    'Relation events',
    () =>
      html`<${RelationEvents}
        job=${{ ...related, id: 'j_root', relatedJobs: [{ ...related, actor: byJob }] }}
      />`,
  ],
  [
    'Board',
    () =>
      html`<${BoardCard}
        id="main"
        board=${{ data: { text: 'All quiet.', updatedAt: 1700000000000, updatedBy: byJob } }}
      />`,
  ],
  [
    'Settings',
    () =>
      html`<${SectionEditor}
        section="logs"
        tabs=${{ target: { schema: { properties: {} } } }}
        entry=${{ data: { value: {}, updatedBy: byJob, updatedAt: 1700000000000 } }}
      />`,
  ],
  [
    'Integrations',
    () =>
      html`<${Timeline}
        rows=${[{ at: 1700000000000, actor: byJob, name: 'guide', category: 'skills', event: 'update', action: 'skill.update', node: 'Installation' }]}
      />`,
  ],
  [
    'Comments',
    () =>
      html`<${CommentList}
        rows=${[{ id: 'jc_1', author: byJob, text: 'Done.', createdAt: 1700000000000 }]}
      />`,
  ],
];

/** @type {StoryObj<typeof UserLink>} */
export const EveryView = {
  beforeEach: () => {
    const get = spyOn(api, 'get').mockResolvedValue({
      jobs: [{ id: jobId, title: 'Speed up the package build' }],
    });
    return () => get.mockRestore();
  },
  render: () =>
    html`<div class="stack">
      ${views.map(([name, view]) => html`<section aria-label=${`${name} view`}>${view()}</section>`)}
    </div>`,
  play: async ({ canvas, canvasElement }) => {
    for (const [name] of views) {
      const view = canvas.getByRole('region', { name: `${name} view` });
      await waitFor(() =>
        expect(view).toHaveTextContent('Speed up the package build')
      );
    }
    await expect(canvasElement.innerText).not.toMatch(/token:|[jt]_0/);
    const relation = canvas.getAllByRole('link', { name: 'Sub-job' })[0];
    await userEvent.hover(relation);
    await expect(relation).toHaveAccessibleDescription(
      /^Created as a sub-job of .* by job “Speed up the package build” on/
    );
    await userEvent.unhover(relation);
  },
};

/** @type {StoryObj<typeof UserLink>} */
export const NarrowActors = {
  render: () =>
    html`<div class="stack">
      ${[
        {
          personId: person.id,
          actor: 'passkey:Linux PC',
          via: 'web',
          ip: '192.0.2.1',
          location: 'Berlin',
        },
        { name: 'Sam Lee', actor: 'token:CI runner', via: 'token' },
        { actor: 'token:job j_example' },
        { actor: 'review-autopilot' },
        { name: 'Morgan', actor: 'cli', via: 'socket' },
        {
          name: 'Former member with a very long display name',
          personId: 'removed',
          via: 'web',
        },
        { actor: null },
      ].map(props => html`<div><${UserLink} ...${props} /></div>`)}
    </div>`,
  play: async ({ canvas, canvasElement }) => {
    await canvas.findByRole('link', { name: person.name });
    const chips = canvasElement.querySelectorAll('.user-link');
    await expect(chips).toHaveLength(7);
    for (const chip of chips) {
      const label = /** @type {HTMLElement} */ (
        chip.querySelector('.truncate')
      );
      const tip = document.getElementById(
        chip.getAttribute('aria-describedby') ?? ''
      );
      await expect(Boolean(tip?.textContent?.includes(label.innerText))).toBe(
        label.scrollWidth > label.clientWidth
      );
      await expect(chip.querySelectorAll('svg')).toHaveLength(
        ['A job', 'review autopilot'].includes(label.innerText) ? 1 : 0
      );
    }
    await expect(chips[0]).toHaveAccessibleDescription(/192.0.2.1 · Berlin/);
    await expect(chips[1]).toHaveAccessibleDescription(
      /Token: CI runner · via API/
    );
    await expect(chips[4]).toHaveAccessibleDescription('via CLI');
  },
};

/** @type {StoryObj<typeof UserLink>} */
export const OwnProfile = {
  parameters: { rights: { admin: false, actions: [], projects: [] } },
  beforeEach: () => {
    const get = spyOn(api, 'get').mockImplementation(async url =>
      url === '/messaging/channels'
        ? { channels: [] }
        : {
            person: {
              ...person,
              id: 'person_story',
              name: 'Claudio',
              aliases: ['C'],
            },
            passkeys: [{ id: 'pk_1', label: 'Work laptop' }],
            sessions: [],
          }
    );
    return () => get.mockRestore();
  },
  render: () => html`<${ProfilePage} />`,
  play: async ({ canvas }) => {
    await canvas.findByText('Also known as C.');
    await expect(canvas.getByText('Approver')).toBeVisible();
    await expect(canvas.getByText('Work laptop')).toBeVisible();
    await expect(
      canvas.getByRole('tab', { name: 'Notifications' })
    ).toBeVisible();
    await expect(canvas.getByRole('tab', { name: 'Sessions' })).toBeVisible();
    await expect(
      canvas.queryByRole('button', { name: /Edit person/ })
    ).toBeNull();
    // Their own profile and the chat channels, never the directory.
    await expect(
      mocked(api.get)
        .mock.calls.map(([url]) => url)
        .toSorted()
    ).toEqual(['/auth/profile', '/messaging/channels']);
  },
};
