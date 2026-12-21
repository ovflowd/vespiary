import { dialects } from './dialect.mjs';

export const previousId = '032_project_revision';
export const developmentId = '043_project_revision';
export const id = '057_project_revision';

export const { sqlite, postgres } = dialects(`
ALTER TABLE projects ADD COLUMN revision INTEGER NOT NULL DEFAULT 0;
`);
