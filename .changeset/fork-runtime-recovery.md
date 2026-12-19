---
'@sakutto/core': minor
'@sakutto/runtime-wllama': minor
---

- Detect runtime stops and isolate crash retries so a single crashing piece does not block the rest of the batch or trigger unnecessary GPU fallbacks.
- Split long adjacent tags to keep prompts and responses within safe bounds.
