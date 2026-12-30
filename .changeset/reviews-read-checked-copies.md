---
"vespiary": patch
---

Reviews and the **Changes** tab now read a copy that the daemon makes, where every Git object ID is
computed from its content again. A changed object stops the review and is named, and so does a
history that was cut short where that would hide a change. The diff also shows what the change tried
to hide: ignored submodules, files behind `.gitattributes`, `.gitignore` or `.ignore` rules, and, in
the **Changes** tab, the text of files that Git takes for binary. A review now copies the history of
its commit, which takes a few seconds and about as much disk as a clone. It holds no tags, since a
job can make them, so `git describe` finds none there. With an agent user, Git LFS files in a
review's checkout are now pointer files.
