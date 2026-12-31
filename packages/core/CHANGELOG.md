# @sakutto/core

## 1.15.2

No changes in this release.

## 1.15.1

### Patch Changes

- 29438a5: Reduce temporary allocations when sanitizing common text and counting tokens. Sanitized text and completion budgets stay the same.

## 1.15.0

### Minor Changes

- cab64eb: Add plaintext piece splitting for selections so HTML-like source text cannot block translation-piece splitting, while page placeholder structure stays protected.

## 1.14.2

### Patch Changes

- 691678b: Enable 4-slot parallel CPU decoding on `c8`/`c4` tiers and align SDK per-slot context budgets (`createTranslator`) with parallel CPU slots.
- e13a597: Improve perceived translation speed and cold-start latency: forward abort signals to wllama completions, scope WebGPU probe cache by adapter and TTL, expose OPFS paths for synchronous read-ahead, parallelize OCR session creation, and yield a single scheduler slot for urgent preempt requests.

## 1.14.1

### Patch Changes

- 5aeaabe: Add a synchronous L1 translation cache with batched IndexedDB reads and non-blocking write-behind persistence. SDK runtime caches remain clearable through their supplied stores.
- 12e9981: Keep up to eight foreground bodies ahead of background work during staged scheduling.
- ba36145: Avoid tokenizer worker round trips for translation prompts that fit well inside the context window.

## 1.14.0

### Minor Changes

- 0749c52: Add an experimental Ollama local-server preset and use Ollama's raw generate API when the standard Ollama endpoint is detected.

## 1.13.0

- Initial version tracked by Changesets. Earlier releases are in the repository [CHANGELOG.md](../../CHANGELOG.md).
