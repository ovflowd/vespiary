---
"vespiary": minor
---

People can link their GitHub, GitLab and Gitea accounts to themselves on their Profile, by signing in
at the host. Vespiary keeps the host's number for the account, the login and the server's address,
and no token. The hosts are those Vespiary has a Git account for; GitHub and GitLab need `gh` or
`glab` on the node and ask for that tool's usual access, and Gitea and a self-managed GitLab need an
application's client ID in the new `instance.gitLinkApps` setting (a GitLab device sign-in of
Vespiary's supplies one too). Owners see the links on the People page and can remove them. Nothing
uses a link yet. A database migration adds the table: upgrade every node that shares a database
before relying on it, since an older node removes people without their links, and do that before
setting `instance.gitLinkApps`, which an older node cannot read.
