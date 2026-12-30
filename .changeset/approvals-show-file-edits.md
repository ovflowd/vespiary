---
"vespiary": minor
---

An approval of a file edit shows what the edit changes on the dashboard and in the CLI. Chat names
the file only and says that the change is not shown. Edits longer than 16,000 characters are
refused, and a request without its change can only be denied. An edit in which Vespiary masks what
looks like a secret is refused too; a reference such as `${NAME}` is fine. Update the primary
first, then every satellite: until then, edits that need approval cannot be approved for jobs there.
