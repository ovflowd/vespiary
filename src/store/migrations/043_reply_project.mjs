export const id = '043_reply_project';

export const sqlite = `
ALTER TABLE replies ADD COLUMN project_id TEXT;
UPDATE replies SET project_id = (
  SELECT COALESCE(j.project_id, r.job_id, a.job_id)
  FROM requests r
  LEFT JOIN approvals a ON a.ref = r.approval_ref
  LEFT JOIN jobs j ON j.id = COALESCE(r.job_id, a.job_id)
  WHERE r.id = replies.request_id
);
`;
export const postgres = sqlite;
