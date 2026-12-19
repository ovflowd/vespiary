import { expect, spyOn, userEvent } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { location } from '../../lib/router.mjs';
import { ProjectsPage } from '../../pages/projects.mjs';
import { ProjectLink } from '../project-link.mjs';

/** @import {Meta,StoryObj} from '@storybook/preact-vite' */
const project = {
  id: 'p_api',
  name: 'public-api',
  source: 'git@github.com:example/api.git',
  sourceKind: 'git',
};

/** @type {Meta<typeof ProjectLink>} */
export default {
  title: 'Components/ProjectLink',
  component: ProjectLink,
  args: { project },
};

/** @type {StoryObj<typeof ProjectLink>} */
export const Repository = {
  play: async ({ canvas }) => {
    const link = canvas.getByRole('link', { name: project.name });
    await expect(link).toHaveAttribute('href', '#/projects?project=p_api');
    await userEvent.hover(link);
    const tip = await canvas.findByRole('tooltip');
    await expect(tip).toHaveTextContent(project.source);
    await userEvent.unhover(link);
  },
};

export const LocalFolder = {
  args: { project: { ...project, sourceKind: 'path', source: '/srv/api' } },
};
export const Deleted = { args: { project: null, fallback: 'former-project' } };

/** @type {StoryObj<typeof ProjectLink>} */
export const NoAccess = {
  parameters: { rights: { admin: false, projects: ['another'], actions: [] } },
  play: async ({ canvas, canvasElement }) => {
    await expect(canvas.getByText(project.name)).toBeVisible();
    await expect(canvas.queryByRole('link')).toBeNull();
    await expect(canvasElement).not.toHaveTextContent(project.source);
  },
};

/** @type {StoryObj<typeof ProjectLink>} */
export const ProjectPage = {
  parameters: { rights: { admin: false, projects: null, actions: [] } },
  beforeEach: () => {
    const previous = location.value;
    location.value = {
      path: '/projects',
      query: new URLSearchParams({ project: project.id }),
    };
    const get = spyOn(api, 'get').mockImplementation(async path =>
      path === '/projects'
        ? {
            projects: [
              { ...project, labels: [], createdAt: Date.now() },
              {
                ...project,
                id: 'p_other',
                name: 'other',
                labels: [],
                createdAt: Date.now(),
              },
            ],
          }
        : {}
    );
    return () => {
      location.value = previous;
      get.mockRestore();
    };
  },
  render: () => html`<${ProjectsPage} />`,
  play: async ({ canvas }) => {
    const jobs = await canvas.findByRole('link', {
      name: 'Jobs for public-api',
    });
    await expect(jobs).toHaveAttribute('href', '#/queue?project=public-api');
    await expect(canvas.queryByRole('link', { name: 'other' })).toBeNull();
    await expect(
      canvas.getByRole('link', { name: 'All projects' })
    ).toHaveAttribute('href', '#/projects');
  },
};
