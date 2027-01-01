---
"vespiary": minor
---

A project's Git policy has a new switch, **Say which agent assisted**. Commits Vespiary writes then
end with a line such as `Assisted-by: Claude Opus 5.6 <noreply@anthropic.com>` in place of
co-author lines: jobs are told not to add `Co-Authored-By` and to leave their changes uncommitted,
and Claude Code's own co-author line is turned off. A commit an agent makes itself gets the same
line before it is signed, on a node with the store. Commit trailers also take `{agent}` for that
text. A project that already has an `Assisted-by` trailer counts as switched on and gets the same
instructions. A satellite on an older version takes no writing job of a project with `{agent}`.
