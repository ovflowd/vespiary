---
"vespiary": minor
---

A satellite's dashboard has a new Primary page, also shown by `vespiary nodes primary`: the projects
and jobs that concern this node, as the primary last sent them, so you can still look while the
primary is away. It is read only and says how old it is. It holds names, states and the titles of
jobs the node holds or ran, never prompts, results or settings. Queued jobs show without a title, and
only on a node with an agent user. The node deletes it after 24 hours without the primary, or once the
primary refuses it. Nothing has to be set up. Update the primary first.
