# Dashboard form drafts

Use `useDraftForm` in `web/js/lib/use-draft-form.mjs` for editable dashboard
forms. Give each form a stable `key` and each record a stable `entityId`.
Use the current resource values and revision for `serverValue` and
`revision`. Declare editable fields in `fields`, using dotted paths for
nested properties. Use `draftFields` for flat forms.

- Render controls from `form.values`. Use `form.set(name)` when a control
  edits one field and `form.replace(values)` when a group edits several
  fields. Leave server refreshes in the resource loader.
- Mark fields that may contain credentials with `{ secret: true }`.
  This includes raw declarations that can contain credentials and environment
  maps. Other draft fields and unfinished entries are scoped to the signed-in
  identity in this tab's session storage. Secret drafts live in memory.
- Use `form.save` with a writer that sends its captured `patch` and
  `revision` to the server. Create actions can send the captured `values`
  and pass `{ reset: true }`. Return the normalized saved value and
  revision when the endpoint returns them. Close a dialog only when
  `form.isDirty()` confirms that no edits remain.
- Pass `draftEntry` with the form and a stable field path to `ChipsField`.
  Custom entry controls can use `form.setPending(path, text)` and clear
  that text when it is committed or removed. A save waits for these entries
  and `DraftStatus` shows the prompt.
- Render `DraftStatus` near the save action. Clean fields follow the live
  resource. Edited fields retain their local value. A conflict shows the
  current server value when the field is safe to display, with **Keep mine**
  and **Use theirs**. A conditional endpoint can return
  `details.current: { value, revision }` with a 409. Project forms
  project the returned record into their form fields.
- Save mutually dependent settings in one transactional request. A batch
  can send per-section tags such as `If-Match: "swarm:3", "providers:5"`.
  For separate operations, use `form.save` with `only` to acknowledge
  each successful section, show each failed section's result, and let the
  user retry the fields still edited.

The dashboard's `DraftProvider` counts unsaved forms for the browser tab
title and registers the browser leave-page confirmation. In-app navigation
preserves drafts, and Settings marks edited sections and provider tabs.
Use an explicit discard action to remove a draft.
