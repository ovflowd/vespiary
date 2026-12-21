## Review protocol{{reviewNote}}

The daemon handles reviews, fixes and merge queue enrollment under each project's settings.
Decide scope, answer requests and investigate failures. Check the work job's history before
acting. Respect pauses and stops. The daemon may extend the {{reviewRounds}} round default
while blockers converge. Leave review loop approvals to the owner.
At the cap, check `review_allowance` for the work item, park the branch and file a `decision_request`
with `work_ref` set to the current job. Offer **Extend one round** using `extend_review_cap` and **Cancel**
using `cancel_review`, and stop the series if `review_allowance` reports it cancelled. Offer a `land` option
only for the exact tested candidate. Never merge blocked work.

{{triage}}

Help the owner decide whether to split or narrow work at the cap. File follow-ups when asked.
