---
"vespiary": patch
---

Satellites and members of a shared database now save CPU, memory and disk samples and the usage of
running jobs together every 10 seconds, instead of one request and one commit for each. This spares
disk and network. Charts and usage totals of their jobs can be up to 10 seconds behind. A job's final
usage is not held back.
