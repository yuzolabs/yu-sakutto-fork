# @sakutto/ocr

Pure PP-OCRv6 pipeline on the zero-dependency [WarpOCR](https://github.com/jammaru/WarpOCR) engine for Sakutto. WarpOCR is also published on [npm](https://www.npmjs.com/package/warpocr).

This package is part of [Sakutto](../../README.md). It provides the environment-independent
detection and recognition pipeline through `OcrPipeline`; the `@sakutto/ocr/web` entry adds the
browser runtime, which since 1.15.0 is the zero-dependency [WarpOCR](https://github.com/jammaru/WarpOCR)
engine (WebGPU with a Rust WASM-SIMD fallback, no `onnxruntime-web` and no external WASM/JS
assets). Use it to run on-device OCR on an `ImageDataLike` image when you already own the model
assets or want Sakutto's download and verification flow.

## Install

```sh
npm install @sakutto/ocr @sakutto/models
```

pnpm and yarn:

```sh
pnpm add @sakutto/ocr @sakutto/models
yarn add @sakutto/ocr @sakutto/models
```

The [WarpOCR](https://github.com/jammaru/WarpOCR) engine is bundled as a regular dependency, so no peer runtime has to be installed
or served. `@sakutto/models` is a dependency of this package and is also the `AssetManager`
used to download and verify the detector and recognizer. The `/web` entry is browser-only; the
package is ESM-only.

## Browser example

Use `OcrPipeline` with your own tensor runner, or import the browser PP-OCRv6 runtime:

```ts
import { AssetManager, OCR_TIER_CATALOG } from '@sakutto/models';
import { openOpfsModelStore } from '@sakutto/models/browser';
import { createWebOcr } from '@sakutto/ocr/web';

const store = await openOpfsModelStore('my-app');
const assets = new AssetManager({ store, bundles: OCR_TIER_CATALOG });
// Download after your own user-consent check.
await assets.download('standard', { signal: new AbortController().signal });

const dictionary = await (await fetch('/ocr/pp-ocrv6-chars.txt')).text();
const ocr = await createWebOcr({ assets, dictionary });
try {
  // ImageDataLike from a canvas or another image decoder.
  console.log((await ocr.recognize(canvasImageData)).text);
} finally {
  await ocr.release();
}
```

`createWebOcr` reads the detector and recognizer through the supplied asset manager. The
dictionary text comes from `dist/assets/pp-ocrv6-chars.txt`; serve a copy at a same-origin
path. See
[`examples/web-vite/prepare-assets.mjs`](https://github.com/yuzolabs/yu-sakutto-fork/blob/main/examples/web-vite/prepare-assets.mjs)
for the exact file list.

Images and OCR output remain local; browser sessions are reusable. WebGPU is opportunistic,
with a single-threaded Rust WASM-SIMD fallback that needs no `crossOriginIsolated` (COOP/COEP)
setup. Model weights are not included: the standard bundle is about 22.9 MB, and the
high-accuracy bundle is about 138.6 MB.

## License

MIT. See [LICENSE](LICENSE).
