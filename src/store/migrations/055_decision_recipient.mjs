export const id = '055_decision_recipient';
export const sqlite =
  'ALTER TABLE approvals ADD COLUMN decision_recipient TEXT';
export const postgres = sqlite;
