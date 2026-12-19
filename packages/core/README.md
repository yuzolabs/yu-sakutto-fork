# @sakutto/core

Sakutto's runtime-independent translation pipeline as a reusable TypeScript library.

This package holds the translation engine, PFML3 prompt handling, glossary normalization,
translation cache keys and stores, scheduling, batching, and an OpenAI-compatible local-server
runtime. It is part of [Sakutto](../../README.md); use it when another application needs the
same pipeline with its own runtime or a local server. For browser inference, pair it with
[`@sakutto/models`](../models/README.md) and [`@sakutto/runtime-wllama`](../runtime-wllama/README.md).

## Install

```sh
npm install @sakutto/core
```

pnpm and yarn:

```sh
pnpm add @sakutto/core
yarn add @sakutto/core
```

For the browser example below, also install the companion packages:

```sh
npm install @sakutto/models @sakutto/runtime-wllama
```

The package is ESM-only and runs on Node.js 20 or later. The main entry also works in browsers
when you supply a `LlamaRuntime`; the local-server runtime is for Node.js or server-side use.

## Local server example

```ts
import { createLocalServerTranslator } from '@sakutto/core/server';

const translator = createLocalServerTranslator(
  {
    baseUrl: 'http://127.0.0.1:8080/v1',
    model: 'pfnet/plamo-3-translate-0.8b',
    apiKey: '',
    timeoutMs: 120_000,
    allowRemote: false,
    parallel: 8,
  },
  { tgt: 'en' },
);

const text = await translator.translateText('こんにちは');
```

`tgt` is the only required translation option. The defaults are `form: 'polite'`,
`priority: 0`, and a non-aborting signal. Use `translator.translate` when streaming deltas;
use `collectTranslation`/`translateText` when final text is enough. Error chunks reject
rather than returning source text as if it were a translation.

With `allowRemote: false`, use the server's final loopback URL: SDK completion requests reject
redirects instead of forwarding the prompt or credentials.

The local-server example above targets PLaMo 3 Translate.

## Browser example

```ts
import { createTranslator } from '@sakutto/core';
import { createModelManager, DEFAULT_MODEL_ID } from '@sakutto/models';
import { openOpfsModelStore } from '@sakutto/models/browser';
import { createWllamaRuntime } from '@sakutto/runtime-wllama';

const models = createModelManager({ store: await openOpfsModelStore('my-app') });
// Call this only after the user accepts the PLaMo Community License.
await models.download(DEFAULT_MODEL_ID, { acceptLicense: 'plamo-community' });
const runtime = await createWllamaRuntime(await models.open());
const translator = createTranslator({ runtime });

console.log(await translator.translateText('こんにちは', { tgt: 'en' }));
```

`createTranslator` also accepts `cache: { store, modelId }` to add the optional translation
cache. The runtime is supplied by `@sakutto/runtime-wllama` or another `LlamaRuntime`
implementation.

## Compatibility

The SDK's optional runtime cache can be cleared through its supplied store. Cache hits do not
write back or refresh eviction timestamps. SDK entries are also keyed by nonblank translation
context, so different contexts are cached separately.

Translation cache keys, IndexedDB names, and SHA-256 behavior are compatibility surfaces.
They are pinned by golden tests because existing extension data must keep working.

## PLaMo model license

PLaMo is distributed under Preferred Networks' PLaMo Community License, not MIT. Commercial use
has conditions that you must check in the license yourself. Products built with PLaMo should show
"Built with PLaMo", and derivative models must include "PLaMo" in their name.

- [PLaMo Community License (English)](https://plamo.preferredai.jp/info/plamo-community-license-en)
- [PLaMo Community License (日本語)](https://plamo.preferredai.jp/info/plamo-community-license-ja)

This section is a summary, not legal advice. Model weights are not included in this package.

## License

MIT. See [LICENSE](LICENSE).
