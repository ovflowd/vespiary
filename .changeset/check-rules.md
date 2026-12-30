---
"vespiary": minor
---

Preview which checks a change needs: a project's rules, what they would have missed and what is
still needed to trust them, on Projects and in the CLI. All configured checks still run. Project
Admins and Owners can prove a rule with a job that changes lines in a scratch checkout and compares
what fails. Update the primary before workers. Projects ignore incompatible legacy `checkSelection`
values and keep them in administrator seed exports and imports until replaced.
