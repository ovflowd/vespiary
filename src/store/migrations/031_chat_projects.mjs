import { dialects } from './dialect.mjs';

export const id = '031_chat_projects';

// NULL identifies older messages whose full project scope was never recorded.
export const { sqlite, postgres } = dialects(`
ALTER TABLE web_chat_messages ADD COLUMN required_projects {{JSON}};
`);
