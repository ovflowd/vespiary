import { expect, spyOn, userEvent, waitFor } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { KnownChecks } from '../known-problems.mjs';

/** @import { StoryObj } from '@storybook/preact-vite' */

const HOUR = 3_600_000;
const docker = 'infra/docker/server.Dockerfile.dockerignore';

/** One file under many names, a few with several, and many with one. */
const PROBLEMS = [
  ...[
    'server Docker allowlist',
    'notas-fichas/tratamentos.ts',
    'noteProcedure.ts',
    'packages/metodo/src/modulos/notas-fichas/noteProcedure.ts',
    'server.Dockerfile.dockerignore',
    'compressionCalibration.ts',
    'notas-fichas/noteProcedure.ts',
    'notas-fichas',
    'tenant-file-access.ts',
    'docker context',
    'COPY allowlist',
    'build',
  ].map(symbol => [docker, symbol]),
  ['.github/scripts/check-source-size.mjs', 'reviewedMeasurements'],
  ['.github/scripts/check-changeset.mjs', 'checkPublishedAncestry'],
  ['apps/server/src/s3-copy-source.py', 'open_directory'],
  ['apps/server/src/s3-copy.ts', 'warnJournal'],
  ['apps/web/src/components/prj/PlanilhasDoProjeto.tsx', 'FormDasTabelas'],
  [
    'apps/web/src/components/grade/ModelRegistration/__tests__/panelSave.test.tsx',
    '"saves the panel once the grade is chosen"',
  ],
  ['packages/db/src/import-local/tenant-file-access.ts', 'withDirectory'],
  ...Array.from({ length: 41 }, (_, i) => [
    `apps/web/src/components/screen${i % 25}/Screen${i % 25}.test.tsx`,
    `renders row ${i}`,
  ]),
];

/** @returns {any[]} Follow-up records, newest first */
const records = () =>
  PROBLEMS.map(([file, symbol], i) => ({
    id: `f${i}`,
    reports: i === 14 ? 23 : (i % 4) + 1,
    createdAt: Date.now() - (i + 60) * HOUR,
    seenAt: Date.now() - (i * 5 + 3) * HOUR,
    finding: { location: { file, symbol, line: 1 } },
  }));

/** @param {any[]} items - All records
 * @returns {() => void} Answers them in two requests, as a list past the server's page does */
const serve = items => {
  const get = spyOn(api, 'get').mockImplementation(async path => {
    const params = new URL(String(path), location.origin).searchParams;
    const rest = Number(params.get('offset')) > 0;
    const part = rest ? items.slice(40) : items.slice(0, 40);
    return { items: part, total: items.length && 201 };
  });
  return () => get.mockRestore();
};

export default {
  title: 'Components/KnownProblems',
  component: KnownChecks,
};

const render = () => html`<${KnownChecks} project=${{ name: 'demo' }} />`;

/** A long list: one row for each file, the rest on demand.
 * @type {StoryObj} */
export const Long = {
  beforeEach: () => serve(records()),
  render,
  play: async ({ canvas }) => {
    await canvas.findByText('60 problems in 33 files');
    const rows = () =>
      canvas.getByRole('list', { name: 'Files' }).children.length;
    await expect(rows()).toBe(15);
    await expect(canvas.getAllByText(/^12 problems/)).toHaveLength(1);
    await expect(
      canvas.queryByRole('link', { name: 'server Docker allowlist' })
    ).toBeNull();
    await userEvent.click(
      canvas.getByRole('button', { name: 'Show more files' })
    );
    await waitFor(() => expect(rows()).toBe(30));

    await userEvent.click(canvas.getByText(/^12 problems/));
    const link = await canvas.findByRole('link', {
      name: 'server Docker allowlist',
    });
    await expect(link).toHaveAttribute('href', '#/followups/f0');
    await expect(link).toHaveAccessibleDescription(
      new RegExp(`${docker}#server Docker allowlist · first reported`)
    );
    await expect(
      canvas.queryByRole('link', { name: 'docker context' })
    ).toBeNull();
    await userEvent.click(canvas.getByRole('button', { name: 'Show more' }));
    const more = await canvas.findByRole('link', { name: 'docker context' });
    await expect(more).toBeVisible();
  },
};

/** Search opens what it finds, and the order and time narrow the list.
 * @type {StoryObj} */
export const Filtered = {
  beforeEach: () => serve(records()),
  render,
  play: async ({ canvas }) => {
    const search = await canvas.findByLabelText('Search');
    await userEvent.type(search, 'noteProcedure');
    await canvas.findByText('3 problems in 1 file');
    const short = await canvas.findByRole('link', { name: 'noteProcedure.ts' });
    await expect(short).toBeVisible();
    await expect(
      canvas.getByRole('link', { name: '…/notas-fichas/noteProcedure.ts' })
    ).toBeVisible();

    await userEvent.clear(search);
    await userEvent.type(search, 'nowhere');
    await canvas.findByText('No matching problems');
    await userEvent.click(
      canvas.getByRole('button', { name: 'Reset filters' })
    );
    await canvas.findByText('60 problems in 33 files');

    const files = () => canvas.getByRole('list', { name: 'Files' }).children;
    await expect(files()[1]).toHaveTextContent('check-source-size.mjs');
    await userEvent.selectOptions(canvas.getByLabelText('Sort'), 'reported');
    await expect(files()[1]).toHaveTextContent('s3-copy-source.py');
    await userEvent.selectOptions(canvas.getByLabelText('Sort'), 'name');
    await expect(files()[0]).toHaveTextContent('check-changeset.mjs');
    await userEvent.selectOptions(canvas.getByLabelText('Last seen'), 'day');
    await canvas.findByText('5 problems in 1 file');
  },
};

/** @type {StoryObj} */
export const None = {
  beforeEach: () => serve([]),
  render,
  play: async ({ canvas }) => {
    const none = await canvas.findByText('None right now.');
    await expect(none).toBeVisible();
    await expect(canvas.queryByLabelText('Search')).toBeNull();
  },
};
