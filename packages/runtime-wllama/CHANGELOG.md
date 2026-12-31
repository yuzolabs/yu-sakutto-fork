# @sakutto/runtime-wllama

## 1.15.2

### Patch Changes

- 97d70e8: Release device-loss listeners after each completion instead of retaining one pending reaction per translation for the lifetime of the runtime. Skip device-loss handling on CPU and keep queued work off a failed GPU worker.
- @sakutto/core@1.15.2

## 1.15.1

### Patch Changes

- Updated dependencies [29438a5]
  - @sakutto/core@1.15.1

## 1.15.0

### Patch Changes

- Updated dependencies [cab64eb]
  - @sakutto/core@1.15.0

## 1.14.2

### Patch Changes

- e13a597: Improve perceived translation speed and cold-start latency: forward abort signals to wllama completions, scope WebGPU probe cache by adapter and TTL, expose OPFS paths for synchronous read-ahead, parallelize OCR session creation, and yield a single scheduler slot for urgent preempt requests.
- Updated dependencies [691678b]
- Updated dependencies [e13a597]
  - @sakutto/core@1.14.2

## 1.14.1

### Patch Changes

- Updated dependencies [5aeaabe]
- Updated dependencies [12e9981]
- Updated dependencies [ba36145]
  - @sakutto/core@1.14.1

## 1.14.0

### Patch Changes

- Updated dependencies [0749c52]
  - @sakutto/core@1.14.0

## 1.13.0

- Initial version tracked by Changesets. Earlier releases are in the repository [CHANGELOG.md](../../CHANGELOG.md).
