---
name: security-audit
description: Use for a security review or audit of Vespiary, and before changing an ownership, permission, path, sandbox or approval check.
---

# Security audit

Read [SECURITY.md](../../../SECURITY.md) (scope) and [docs/security.md](../../../docs/security.md)
(threat model and documented limits) first. A documented limit is not a new finding unless it breaks
something the docs say holds.

## Table of Contents

- [Ground rules](#ground-rules)
- [Attackers to assume](#attackers-to-assume)
- [Questions that find the serious problems](#questions-that-find-the-serious-problems)
- [Looking for problems](#looking-for-problems)
- [Fixing problems](#fixing-problems)

## Ground rules

- Test only this repository's code, on local test instances. No scans, requests or logins against
  anyone's systems, and never the installed Vespiary.
- Use made-up secrets only. Work on a copy (`git archive` into an empty folder), not on a shared
  tree.
- A test with a real second system user runs in a throwaway container or with the owner's consent.
- Findings stay out of Git, issues, pull requests, job prompts and commit messages until the fix is
  released. Report privately, as `SECURITY.md` says.

## Attackers to assume

- A job that read text from strangers
- A job that was told to misbehave
- Another local user
- Someone in a chat
- A client with a token of each role
- A satellite or runner that was taken over

## Questions that find the serious problems

1. Where does the daemon read, write, run or delete inside a folder a job can write? Think of links,
   renames, swaps between two steps, FIFOs, huge files and Git's own configuration and hooks.
2. What can a job change that the daemon, the owner's shell or a command under `sudo` later runs or
   trusts?
3. What can one job do to another job of the same user?
4. Can anything an agent holds or writes count as a person's approval or decision?
5. Does the person who approves see everything the approval covers?
6. What reaches a target branch without the full checks?
7. Could a message or release note lead a person to run a program that a job planted?
8. Is each right checked again as the last step, and does an empty or unreadable answer ever count as
   a pass?

## Looking for problems

- Split the code into areas and attack each one.
- Have a second reader try to refute each finding.
- Prefer a script that shows the problem. Say what was run, what was only read and what was not
  looked at.
- If you could not trigger a race, write "not triggered in N tries", not "fixed".
- Rank by what an attacker needs and gets, and say what an owner can do until the fix is out.

## Fixing problems

- A fix has a test that fails without it and a neutral changelog line.
- A second reader attacks the fix itself. If the fix changes after that, have the change reviewed
  too.
- Run the merged result, not only each patch alone.
- Passing tests do not prove that masking works. Run the old and new code on the same varied inputs,
  including real tool output cut at many positions, and compare.
