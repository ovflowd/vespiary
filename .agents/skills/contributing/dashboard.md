# Dashboard

[Dashboard components](../../../CONTRIBUTING.md#dashboard-components) covers the shared components,
layout helpers and stories.

## Screenshots

Take screenshots of the changed screens at phone and desktop width, in light and dark, and look at
them before handing over. A new state gets a story.

## Design

- Reuse the shared component. Each control has one look.
- One main button per page.
- A badge is never as large as a button.
- Use plain words, and show no internal ids.
- A button's accessible name matches what it shows.
- HTML and CSS come before JavaScript: use the native `dialog`, `details`, `popover` and form
  validation (`required`, `min`, `pattern`, `:user-invalid`), and write script only for what they
  cannot do. What can work without script should.
- Write small components of your own. A library has to be small and easy to restyle, and needs the
  maintainer's agreement.
- Before an action that merges work, or turns on automatic merging, say what it will do and ask for
  confirmation, even right after a passkey check.

## Checked by tests

- Show loading only through the shared placeholders (`SkeletonText`, `SkeletonRow`, `SkeletonCard`)
  and `LoadingStatus`. Spinners are for busy buttons.
- Keep request paths literal, as in `api.patch('/path')`. The CLI parity test reads them to check
  that the CLI can do what the dashboard does.
