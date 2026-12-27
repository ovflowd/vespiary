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

## Groups

A group says what, a membership says where. `grantsOf(person)` in `src/access/groups.mjs` gives
somebody's memberships, each with its permissions and its projects (`null` for every one).
`can`, `may` and `effectivePermissions` all read them there. Only these still go by `roles`:

- `owner` there may do everything, in `can` and wherever something is for owners only. The group
  `Owner` always writes that role.
- `matchesRoles`, for messages to `role:<name>`, and `mayRun` for chat commands that name roles
  instead of a permission.
- `isTrusted`, for sending files: the role `approver` counts beside a list of actions from before
  groups.

The rules:

- Permissions of several groups add up, and there is no deny.
- A permission and its project have to come from the same group. `effectivePermissions` adds up
  the actions and the projects separately, so use it for "somewhere" and for reading only. Ask
  `may(person, action, { project })` or `can` with a resource before somebody acts.
- Somebody in no group gets nothing, not even reading.
- `operations` in `src/access/index.mjs` names the permission an operation needs. What is not in
  it is for owners only.
- What belongs to no project needs the permission for every project: ask `isGrantedEverywhere`, or
  `can` with a `system` resource. For `approve` that means `approvesForServer`: `Owner`,
  `Approver (older)`, an owner's own group or a list from before groups, never a newer built-in
  group.
- `PERSON_ACTIONS` are what an owner's own group and a list from before groups can hold, and what
  older versions are told. `PERMISSIONS` adds what only built-in groups hold.
  `effectivePermissions` and `rights.actions` add up the former only; `heldPermissions` gives all.
- On a route, `requireAction` lets in whoever has a permission somewhere, so the handler must call
  `assertMayIn` for the project. `requireEverywhere` is for what belongs to no project.
- A change that gives somebody more needs a fresh passkey
  ([Sensitive actions](security.md#sensitive-actions)). `gainsRights` in `src/access/sensitive.mjs`
  compares every permission with the projects it holds in, never the added-up lists, inside the
  write. Taking something away asks nobody.
- The lists of the built-in groups (`GROUPS`) are written out and pinned by a test. A new
  permission reaches nobody through an update.

A token of a person acts as them. `authOfToken` in `src/api/auth/rights.mjs` gives its caller the
person's memberships, each cut to the token's list by `limitTo`, so `can`, `may` and everything above
work on it as on the person. Two rules follow for whoever writes a route:

- Ask `isPerson(auth)` before applying somebody's limits, never `auth.via === 'web'`: that would let
  their tokens past them. Ask `via` only for what needs a browser, a passkey or a private note.
- Keep who asked with `askerOf(auth)` from `src/access/principal.mjs`. It is the token, not its
  person, so the person can answer.

`src/api/__tests__/person-tokens-routes.test.mjs` calls every route as a person and with a token of
theirs that has all of their permissions, and compares the answers. A route that treats the two
otherwise needs a reason there.

`people.member_of` holds the memberships. `roles` and `permissions` stay beside it for versions
before groups, always written with it and never saying more, except that they cannot say "in no
group". `member_of` carries a fingerprint of those two. When it no longer matches, an older version
changed the person, and the older columns count. They also count for somebody nobody has saved since
the upgrade, and for a list of actions of their own, which is a group without a name.

`src/access/__tests__/before-groups.test.mjs` compares all of this with a frozen copy of the code
before groups. Never update that copy to make the test pass.
