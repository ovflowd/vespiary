# Human decisions

Use **Approvals** to answer questions that need an owner or administrator. A decision card
shows the context, what each option does, the recommended option, and what happens if nobody
answers. To add a note, pick **Continue with a note** in the menu beside the button. Vespiary
records the result in approval history and wakes the requesting orchestrator with the chosen option and note.

## Find and answer a decision

Pending decisions appear in the Approvals badge and the notification center. Owners and
administrators linked to a [chat channel](messaging.md) also get a private message with the
reference and, when the instance has a public URL, a link to the card. The chat group gets
nothing. For a landing, Vespiary never sends the address of the change in chat: open the dashboard
to [look at it](merge-queue.md#authorize-landing). An unanswered decision that reaches one hour
appears on Overview. Vespiary does not send the message again unless you set
[decision reminders](messaging.md#what-vespiary-sends). Proposed checks can wait, so they are never
overdue and nobody is reminded of them.

In the dashboard, choose an option and confirm it. You can also use the CLI for decisions
that do not need a dashboard dialog or passkey.

```sh
vespiary approvals show <ref>
vespiary approvals choose <ref> "Defer" --note "Wait for the next release window."
```

`Answer in note`, and a choice that asks for clarification, need a note that is not blank.

Only owners and administrators can select an option. A landing choice needs a fresh dashboard
owner passkey and authorizes exactly the candidate and base the merge queue checked. Use the
original credential, terms or channel dialog to sign in, replace credentials, acknowledge terms or
connect a chat channel. Adding checks that an agent proposed needs an owner's
[passkey](security.md#sensitive-actions) too.

## File a decision from the orchestrator

Call [`decision_request`](mcp.md#tools) with a short title, Markdown context and two or more
options. Each option has a unique label and a line describing the consequence. Set
`recommendation` and `default` to exact labels. A default must be an option without an action.
Omit it to expire without selecting an option. `expires_in` is measured in seconds and
defaults to one day. `work_ref` links the approval to a job or escalates an open request.
The original requester and the principal who escalated it are recorded separately. Choose
`request_clarification` with a note to continue the thread. Approval of the proposed action
requires an independent decision.

A completed orchestrator reply that looks like an owner question becomes a request that waits
for a person, not an approval, unless a question of the orchestrator is already open. An explicit
final sentence such as “Waiting for the owner.” also counts. Mentioning that wait in a progress
summary does not. The person's reply goes back to the orchestrator. `vespiary doctor` flags a
detected wait when Vespiary could not post the request.

## Act on a choice

- The review loop [asks about its rounds itself](review-autopilot.md#automatic-extensions). A
  decision can still add one round with `extend_review_cap` or end the review series with
  `cancel_review`, and `review_allowance` shows the cap for the work item, including approved
  extensions. File minor review findings as follow-ups before landing reviewed work.
- The merge queue files a decision when the checked candidate needs approval. An explicit
  `land` option must reference the same tested candidate and project policy. The approval it gives
  counts for the reviewed commit and review, so a moved target alone does not need a new one
  ([While work waits](merge-queue.md#while-work-waits)).
- Use `reauthorize` with an account ID or `accept_terms` with an integration review ID to open
  the owner's credential or acknowledgement workflow. Enter credentials only in the provider
  flow or account credential form. Vespiary verifies the owner's receipt for that target
  before it records the choice.
- To connect or change a chat channel, call [`propose_channel`](mcp.md#integrations) instead.
  Vespiary words this decision itself and opens the channel form with the proposed values. It
  records the choice once the owner has saved the channel
  ([how it works](messaging.md#let-an-agent-prepare-a-channel)).
- To add checks to a project, call [`propose_checks`](mcp.md#approvals). Jobs can do that too, for
  their own project ([how it works](merge-queue.md#let-agents-propose-checks)).
- For an ambiguous requirement or conflict, link the job or request so the orchestrator can
  resume with the owner's answer.
- For a budget or usage decision, an owner can choose `set_model` to change the provider or
  model of a queued job, or `cancel` to cancel that job. For a release gate, `resume` can
  requeue a parked job after sign-off. Existing safety gates and runner holds still apply.
- For other risky operations, document the choice and its consequence. The operation's own
  confirmation and authorization checks still apply.

Vespiary saves the choice, audit record and local action together. If the action is no longer
available, the decision remains pending so the owner can choose another option.
