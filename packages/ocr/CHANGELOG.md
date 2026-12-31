# @sakutto/ocr

## 1.15.2

### Patch Changes

- @sakutto/core@1.15.2
  - @sakutto/models@1.15.2

## 1.15.1

### Patch Changes

- 6c7de91: Dispose a newly created WarpOCR engine if its initialization was canceled before the caller received it.
- Updated dependencies [29438a5]
  - @sakutto/core@1.15.1
  - @sakutto/models@1.15.1

## 1.15.0

### Minor Changes

- b8887a9: Replace the ONNX Runtime Web OCR runtime with the zero-dependency [WarpOCR](https://www.npmjs.com/package/warpocr) engine (WebGPU with a single-threaded Rust WASM-SIMD fallback, no COOP/COEP requirement). `onnxruntime-web` is no longer a peer dependency and no external WASM/JS assets need to be served. `WebOcrOptions.assetBase` is deprecated, ignored, and will be removed in the next major release; the never-published source-level `./runtime-assets` export is removed. On a NVIDIA Tesla T4 the standard-tier engine recognizes the 8-case CC0 benchmark about 20x faster at equal or better character accuracy.

### Patch Changes

- 2011378: Link WarpOCR in the package README.
- Updated dependencies [cab64eb]
  - @sakutto/core@1.15.0
  - @sakutto/models@1.15.0

## 1.14.2

### Patch Changes

- e13a597: Improve perceived translation speed and cold-start latency: forward abort signals to wllama completions, scope WebGPU probe cache by adapter and TTL, expose OPFS paths for synchronous read-ahead, parallelize OCR session creation, and yield a single scheduler slot for urgent preempt requests.
- Updated dependencies [691678b]
- Updated dependencies [e13a597]
  - @sakutto/core@1.14.2
  - @sakutto/models@1.14.2

## 1.14.1

### Patch Changes

- 363b4e3: Reduce OCR recognition scheduling overhead with time-based event-loop yields and width-grouped recognition microbatches.
- Updated dependencies [5aeaabe]
- Updated dependencies [12e9981]
- Updated dependencies [ba36145]
  - @sakutto/core@1.14.1
  - @sakutto/models@1.14.1

## 1.14.0

### Patch Changes

- Updated dependencies [0749c52]
  - @sakutto/core@1.14.0
  - @sakutto/models@1.14.0

## 1.13.0

- Initial version tracked by Changesets. Earlier releases are in the repository [CHANGELOG.md](../../CHANGELOG.md).
