---
"vespiary": patch
---

A job no longer fails to end on PostgreSQL when its results hold half of a character, for example a test name that was cut inside an emoji. The half is stored as the sign for an unreadable character. This holds for everything Vespiary keeps as JSON.
