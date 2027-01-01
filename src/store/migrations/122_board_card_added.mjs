import { dialects } from './dialect.mjs';

export const id = '122_board_card_added';

// A card has a row once somebody put it in a column, also on a board that finds
// its tasks itself. `added` keeps that apart from adding it to a board filled by
// hand, as the rows from before were.
export const { sqlite, postgres } = dialects(`
ALTER TABLE board_cards ADD COLUMN added INTEGER NOT NULL DEFAULT 1;
`);
