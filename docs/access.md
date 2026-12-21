# Access and notification delivery

`src/access/index.mjs` exposes `can(person, permission, resource)` and
`accessFor(people).peopleWith(permission, resource)`. Pass the current person
record to `can`. A resource names the applicable project, node, integration,
person or system. Resolve a project to its id and name before checking a grant
so existing name-based project assignments continue to work.

`recipientsFor(event, people)` intersects a notification's scoped grant with any
explicit recipient selector. Use `notifications.receive:<kind>` for notices and
feature grants such as `job.approve` and `request.answer` for operations. A
person-scoped event goes only to that person. The notification center builds
approval and request notices from the current pending state. Their links open
the page where a person can act on them.

Delivery evaluates current access before sending. Private notification content
uses direct messages. Membership in an external group does not prove access to
a Vespiary resource. Dashboard chat uses the current grants before pagination
and before counting unread messages. Stored digests retain item keys and rebuild
their text from the current inbox. Other legacy outbound rows without access
metadata are owner-only. Legacy digests and legacy job replies are hidden from
everyone, owners included: their items or required capability were never
recorded, so Vespiary keeps the rows but never replays them.

## ACL integration in 0.4.0

Replace the existing role and project checks behind `can` with effective
grants. Combine direct grants, group membership and collaborator grants on each
resource. Keep owner, admin, approver, member and view-only presets as sets of
permission names. A collaborator can hold a different preset or explicit grants
on each project. Administrative grants apply only within their assigned scope.

Keep producer code on the same permission names and resource identifiers.
Update the query projection used by dashboard chat and logs to reflect the
same ACL snapshot before pagination. Resolve the current directory and grants
for each delivery attempt.
