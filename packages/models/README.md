# @sakutto/models

Verified PLaMo and PP-OCRv6 model downloads with resumable storage adapters for Sakutto.

This package is part of [Sakutto](../../README.md). It downloads model and OCR assets from
pinned revisions, verifies their size and SHA-256 before committing them, and stores them through
a `ModelFileStore` adapter. Use it when your application needs to fetch PLaMo or PP-OCRv6
weights and keep them on disk or in browser storage. It does not load a runtime: open the
verified Blob and pass it to `@sakutto/runtime-wllama` or your own runtime.

## Install

```sh
npm install @sakutto/models
```

pnpm and yarn:

```sh
pnpm add @sakutto/models
yarn add @sakutto/models
```

`@sakutto/models` depends on `@sakutto/core` and installs it automatically. For browser
translation, the usual companions are `@sakutto/runtime-wllama` to run the downloaded PLaMo
GGUF and `@sakutto/core` for the translator facade. Both storage adapters are ESM-only; the
Node adapter requires Node.js 20.3 or later.

## Browser example

```ts
import { createModelManager, DEFAULT_MODEL_ID } from '@sakutto/models';
import { openOpfsModelStore } from '@sakutto/models/browser';

const models = createModelManager({ store: await openOpfsModelStore('my-app') });
// Call this only after the user accepts the PLaMo Community License.
await models.download(DEFAULT_MODEL_ID, { acceptLicense: 'plamo-community' });
const file = await models.open(DEFAULT_MODEL_ID);
```

Use `@sakutto/models/node` and `await openNodeModelStore(directory)` for a private, app-owned
filesystem directory, or implement `ModelFileStore`. `open` never downloads missing files.
Downloads use pinned revisions and verify size and SHA-256 before committing files. The default
0.8B PLaMo model is about 546 MB; model weights are not shipped in this package. The code is MIT;
the PLaMo and PaddleOCR assets retain their respective licenses, included under `dist/licenses`.

## PLaMo model license

PLaMo is distributed under Preferred Networks' PLaMo Community License, not MIT. Commercial use
has conditions that you must check in the license yourself. Products built with PLaMo should show
"Built with PLaMo", and derivative models must include "PLaMo" in their name.

- [PLaMo Community License (English)](https://plamo.preferredai.jp/info/plamo-community-license-en)
- [PLaMo Community License (日本語)](https://plamo.preferredai.jp/info/plamo-community-license-ja)

This section is a summary, not legal advice. Model weights are not included in this package.

## License

MIT. See [LICENSE](LICENSE).
