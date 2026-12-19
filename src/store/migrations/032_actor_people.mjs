export const id = '032_actor_people';
export const sqlite = `
ALTER TABLE approvals ADD COLUMN decider_person_id TEXT;
ALTER TABLE audit ADD COLUMN actor_person_id TEXT;
`;
export const postgres = sqlite;
