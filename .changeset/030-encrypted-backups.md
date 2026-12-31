---
"vespiary": minor
---

Backups are now encrypted with a key of their own, also the copies that a move or a restore keeps.
Save that key: `vespiary backup` shows it the first time, and `vespiary backup-key show` shows it
again. Without it a backup is lost when the machine is. A backup that was changed or cut short is
refused. A backup made by 0.2.x is a plain file, and `vespiary restore` takes it only with `--plain`.
The API can list, make, download and upload backups, show and change the key, and restore a backup:
Vespiary then stops and applies it as it starts again. A restore no longer turns on anything that
runs, reaches or approves: projects keep their setup commands and settings as they are now, and what
only the backup has comes back switched off.
