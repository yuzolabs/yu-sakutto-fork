# @sakutto/runtime-wllama

Browser runtime for running PLaMo GGUF models with Sakutto's patched wllama build.

This package is part of [Sakutto](../../README.md). It loads a verified PLaMo GGUF Blob in a
browser, selects WebGPU or CPU/WASM, and returns a `LlamaRuntime` for `@sakutto/core`. Use it
with `@sakutto/models` when you want Sakutto's download and storage handling, or supply your
own Blob. The package is browser-only and ESM-only.

## Install

```sh
npm install @sakutto/runtime-wllama @sakutto/core
```

pnpm and yarn:

```sh
pnpm add @sakutto/runtime-wllama @sakutto/core
yarn add @sakutto/runtime-wllama @sakutto/core
```

`@sakutto/core` is a dependency and the source of `createTranslator`. Pair the runtime with
`@sakutto/models` to download and verify a PLaMo model, or pass any verified GGUF Blob.

## Browser example

```ts
import { createTranslator } from '@sakutto/core';
import { createWllamaRuntime } from '@sakutto/runtime-wllama';

const runtime = await createWllamaRuntime(modelBlob);
try {
  const translator = createTranslator({ runtime });
  console.log(await translator.translateText('こんにちは', { src: 'ja', tgt: 'en' }));
} finally {
  await runtime.dispose();
}
```

## Browser notes

Serve the package's `dist/assets` at `/vendor/wllama/` on the application origin, or set
`assetBase` to a different same-origin directory. Keep all worker, JavaScript and WASM files
together. These are the exact verified artifacts from `pnpm build:wllama`; no runtime code is
fetched from a CDN. The default `backend: 'auto'` attempts WebGPU when available and falls back
to CPU/WASM if the GPU cannot load the model. Use `backend: 'cpu-wasm'` to select WASM explicitly.
Serve COOP/COEP headers for threaded WASM; the compatibility build can run without shared memory.
Cold model loading is more expensive than repeated requests: reuse the runtime and call
`dispose` when finished. Model weights are supplied separately.

## PLaMo model license

PLaMo is distributed under Preferred Networks' PLaMo Community License, not MIT. Commercial use
has conditions that you must check in the license yourself. Products built with PLaMo should show
"Built with PLaMo", and derivative models must include "PLaMo" in their name.

- [PLaMo Community License (English)](https://plamo.preferredai.jp/info/plamo-community-license-en)
- [PLaMo Community License (日本語)](https://plamo.preferredai.jp/info/plamo-community-license-ja)

This section is a summary, not legal advice. Model weights are not included in this package.

## License

MIT. See [LICENSE](LICENSE).
