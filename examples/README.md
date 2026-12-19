# Sakutto SDK examples

From the repo, generate the release-style tarballs with `pnpm build:wllama` once, then
`node scripts/pack-libraries.mjs /absolute/path/to/tarballs`. This is only for SDK distributions;
extension development still consumes workspace source.

Copy either example outside the workspace to avoid resolving workspace source. In the web example
install the four local tarballs for core, models, OCR and runtime-wllama together, then run
`npm run typecheck` and `npm run dev`. For example:

```sh
npm install /absolute/path/to/tarballs/sakutto-{core,models,ocr,runtime-wllama}-1.13.0.tgz
npm run dev
```

Open the local Vite URL. Accept the PLaMo model license, click each download button, then use
**Translate** and **Recognize text**. You can supply your own image or use the drawn sample.
The web example serves worker/WASM assets from its own origin with cross-origin isolation.
Only explicit model downloads contact the model host. Images and text are processed on-device.
The first request includes model/session initialization; repeated calls reuse the loaded runtime.
Use `npm run build` followed by `npm run preview` to verify a production bundle.

For the Node server, install only the core tarball. Start your PLaMo 3 (PFML3) server with a
`/v1/completions` endpoint (for example, a recent llama.cpp server and the pinned GGUF), then run:

```sh
npm install /absolute/path/to/tarballs/sakutto-core-1.13.0.tgz
PFML3_URL=http://127.0.0.1:8080/v1 npm start
curl --json '{"text":"猫が窓のそばで眠っています。"}' http://127.0.0.1:4174/translate
```

The example listens on loopback, requires `Content-Type: application/json`, and rejects requests
with a browser `Origin` header. Text is sent to the configured local inference process,
not to a hosted translation API. For meaningful timing comparisons, measure cold initialization
and warm inference separately, and record the model, backend, thread count and hardware.
