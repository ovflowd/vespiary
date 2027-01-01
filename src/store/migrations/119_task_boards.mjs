import { dialects } from './dialect.mjs';

export const id = '119_task_boards';

// Boards name tasks and copy none of their words. `board_cards` has a row only
// where somebody added a card to a board, or put it in a column.
export const { sqlite, postgres } = dialects(`
CREATE TABLE boards (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  shared INTEGER NOT NULL DEFAULT 0,
  membership TEXT NOT NULL DEFAULT 'matching',
  projects {{JSON}},
  filter {{JSON}} NOT NULL,
  columns {{JSON}} NOT NULL,
  layout TEXT NOT NULL DEFAULT 'board',
  revision INTEGER NOT NULL DEFAULT 1,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);
CREATE TABLE board_cards (
  board_id TEXT NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  column_id TEXT,
  PRIMARY KEY (board_id, task_id)
);
CREATE INDEX board_cards_column ON board_cards(board_id, column_id);
CREATE INDEX board_cards_task ON board_cards(task_id);
`);
