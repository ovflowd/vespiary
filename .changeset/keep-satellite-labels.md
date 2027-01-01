---
"vespiary": minor
---

A satellite brings its labels when it first joins, and the primary keeps them after that. Admins
change them with `vespiary nodes labels <node-id> --set`. A label added to a joined satellite's
`cluster.labels` no longer takes effect by itself: also set it on the primary, after updating the
primary. The satellite logs a warning while the two differ.
