---
"vespiary": minor
---

Chat is quieter and easier to read. Notes the orchestrator writes on its own arrive at once only
when you have to act, up to 3 an hour for each person. Information, progress and what is over the
limit join the daily digest, and the orchestrator is told so. Approvals, decisions, requests
and Vespiary's own alerts never count towards the limit. A message about one matter has
about 400 characters; a longer one is cut, keeps its `To do:` line and ends with a link. Approvals,
answers and the list of waiting requests stay whole. Alerts name the job and project, links to
Alerts are no longer cut, WhatsApp shows no stray `**`, and a held job is no longer called failed.

What changes for existing installations: saved settings and rules stay valid and still win. Without a
rule for `messages`, information the orchestrator addresses to you now waits for the daily digest
instead of arriving at once. Its general information and its alerts to the owners, which the
default preset left out, now arrive too: in the digest and at once. `notify_humans` refuses more than
400 characters from an orchestrator. A daily overview is shorter, with a link to the dashboard.
To get every addressed note at once again, without a limit, set two rules to `immediate`:
`vespiary config set messaging.notifications.defaults.messages immediate`, and the same for
`messaging.notifications.defaults.questions`.
