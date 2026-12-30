---
"vespiary": patch
---

Cleanup no longer deletes the folders of jobs that the database does not know, as after switching to
a new database or restoring an older backup. It removes a job's folder only once that job was deleted
from the history, which the database now records. If the database knows none of the jobs with a folder
on a node, or without any job folder none of the files from the dashboard chat, Vespiary raises an
alert at start and cleans up no files on that node until you run `vespiary janitor run --apply` there
or choose **Clean up now**. Folders of jobs deleted before this update that are still there stay.
Update every node that shares the database.
