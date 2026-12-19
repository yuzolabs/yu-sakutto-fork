# Sakutto 翻訳コアのライブラリ化設計

## 1. 目的

Sakutto に実装済みの翻訳処理を拡張機能から切り出し、他の Web アプリ・CLI・バックエンドからも再利用できる OSS library にする。

対象は次の 4 つである。

1. **翻訳パイプライン**: PFML3 prompt 生成、入力正規化、文分割、batching、長文分割、優先度 queue、streaming 順序制御、失敗時復帰、degenerate output 検出。
2. **用語集・辞書機能**: 用語集の正規化、merge、CSV import/export、prompt への反映、cache key への反映。
3. **モデル管理**: PLaMo / OCR asset の pinned URL、再開可能な download、SHA-256 検証、保存場所 abstraction。
4. **OCR パイプライン**: PP-OCRv6 の前処理、検出、認識、CTC decode、縦書き・横書きの reading order。

これは hosted backend service を作る話ではない。Sakutto の強みは local-first で、本文・用語集・翻訳結果を外部へ送らないことにある。library 化後も既定は利用アプリ側の端末・サーバー内で完結する。

## 2. 絶対条件

- 拡張機能本体の操作手順を増やさない。
- 拡張機能本体の既定挙動を変えない。
- popup / onboarding / settings / PDF reader / OCR / captions / typed translation の UX を変えない。
- モデル保存場所、shared folder の意味論、cache、IndexedDB、OPFS path を変えない。
- 翻訳出力、順序、cache key、prompt を意図せず変えない。
- `pnpm dev` / `pnpm build` / `pnpm zip` / `pnpm test` / `pnpm typecheck` / `pnpm test:e2e` のコマンドと手順を今のまま使えるようにする。package build を事前に実行する手順を追加しない。
- 一度に大規模 rewrite しない。まず `src/` 内で依存を整理し、その後 `packages/` へ移す。

library 化は「拡張機能の内部実装を、拡張機能も利用する公開 package に移す」のであって、拡張機能の製品仕様を変えるものではない。

## 3. 現状の観察

コードはすでにかなり切り出しやすい形になっている。

- `src/engine/types.ts` の `Engine.translate(segments, options)` は、ID 付き segment を受け取り `TranslationChunk` を stream する小さい interface。
- `src/engine/in-browser/engine.ts` は名前に `InBrowser` とあるが、実際には WebGPU 専用ではなく翻訳パイプライン本体。`LlamaRuntime` interface を注入できるため、wllama・local server・test fake を差し替えられる。
- `src/engine/local-server/runtime.ts` は同じ `LlamaRuntime` を OpenAI-compatible `/v1/completions` server に接続する。
- `src/engine/model/file-store.ts` の `ModelFileStore` は storage abstraction。OPFS / shared folder の実装はあるが、Node filesystem implementation を足せる形。
- `src/engine/cache/store.ts` も `TranslationCacheStore` abstraction があり、IndexedDB と memory implementation が分かれている。
- `src/engine/ocr/pipeline.ts` は pure orchestration で、ONNX Runtime に直接依存しない。`OcrRunner` を注入する設計。
- `src/pdf/session.ts` は `PdfEngine` interface 経由で翻訳 engine を受け取る。

一方、移行前に解くべき結合もある。

- `src/engine/cache/key.ts` は `src/engine/model/sha256.ts` に依存し、cache が models を向いている。
- `src/engine/model/manager.ts` は download だけでなく runtime load も担当し、`BackendSelection`・`LlamaRuntime`・`ModelStatus` に依存している。
- `src/engine/model/manager.ts` は `SharedFolderModelFileStore` を `instanceof` で分岐している。
- `src/shared/engine-status.ts` と `src/engine/model/*` が相互 import している。
- `src/engine/local-server/client.ts` は拡張機能の `Settings` を import している。
- `src/engine/ocr/host.ts`・`codec.ts` は offscreen protocol を import している。
- `src/engine/wllama/*` と `src/engine/ocr/runtime.ts` は `wxt/browser` の `browser.runtime.getURL` に依存する。
- `__SAKUTTO_FAKE_ENGINE__`、`import.meta.env`、`?worker`、`?raw` など bundler/extension 固有の記法が core 候補に残っている。

## 4. 推奨アーキテクチャ

### 4.1 package 構成

最初の公開 package は 5 つに絞る。5 package は同じ version に揃え、拡張機能とは独立して semver でリリースする。

```text
packages/
  core/                 翻訳パイプライン、glossary、cache、server runtime。
  models/               PLaMo/OCR asset の download・verify・store abstraction。
  runtime-wllama/       patched wllama runtime adapter。browser/worker 向け。
  ocr/                  pure OCR pipeline と `/web` WarpOCR adapter。
  pdf/                  pure PDF layout と text fitting。PDF viewer に依存しない。
```

依存方向は一方向にする。

```text
@sakutto/core
  ↑                    ↑
@sakutto/models    @sakutto/runtime-wllama
  ↑                    ↑
@sakutto/ocr       extension / consumer apps ─→ @sakutto/pdf
```

正確には `models` は core の runtime interface や hash primitive を使ってよいが、core は models・OCR・pdf・extension を import しない。`runtime-wllama` は models を知らなくてよい。Blob を受け取って runtime を返すだけにし、model file の取得と runtime 作成の合成は利用アプリか facade が行う。`pdf` は他の package に依存しない leaf で、extension と consumer apps が直接使う。

### 4.2 package は TS source から直接読む

開発時の拡張機能は package の TypeScript source を直接解決する。`dist` を先に build する手順を増やさない。

- workspace 内では `exports` を `src/index.ts` と subpath source に向ける。
- npm publish 時だけ `publishConfig.exports` で `dist` に差し替える。
- `dist` build は publish workflow の中だけで実行する。
- `pnpm dev` / `pnpm test` / `pnpm typecheck` / `pnpm test:e2e` が package build なしで動くことを Phase 0 の受け入れ条件にする。
- package 側に install script を足さない。ルートの `postinstall: wxt prepare` は維持する。
- workspace glob は `packages/*` だけにし、npm で独立している `site/` を巻き込まない。

### 4.3 tooling が `packages/` を拾う

Phase 0 で次を同時に更新する。

- `tsconfig.json`: `packages/**` を typecheck 対象に入れる。
- `vitest.config.ts`: package 内の test と source を拾い、alias を解決する。
- `eslint.config.mjs`: 移動したコードにも lint rule が掛かるようにする。
- `scripts/wllama-cache-key.ts`: `src/engine/wllama/firefox-webgpu-kick.ts` の直書き path を、移動後も正しい source を hash する形にする。
- `scripts/compare-extension-builds.ts`: 再現 build の比較に使う。
- `scripts/bench/*`: `src/engine` import が残っているかを grep し、必要なものを更新する。

## 5. package ごとの設計

### 5.1 `@sakutto/core`

最初の中心 package。以下を入れる。

- `TranslateSegment` / `TranslateOptions` / `TranslationChunk` / `Engine` types
- `EngineError`
- PFML3 prompt builder / output cleaner
- PLaMo 言語 canonicalization（Chrome-only 言語処理は extension 側へ分離）
- 入力 sanitize、文分割、長文分割、token estimation、degenerate output detection
- `planWork` と batching policy
- `JobScheduler` / priority queue / chunk stream
- `SakuttoTranslationEngine`（現在の `InBrowserEngine` に相当）
- `CachingEngine` / cache key / memory cache store
- glossary 正規化、merge、CSV parse/serialize
- `LlamaRuntime` / `CompletionRequest` / `BackendKind` / `BackendSelection` / `CONTEXT_TOKENS` / `refillsFreeSlots`
- server runtime clientは subpath `@sakutto/core/server` に置く
- 便利関数 `translateText` と `collectTranslation`

`InBrowserEngine` という名前は public API として不適切なので、公開名は `SakuttoTranslationEngine` とする。拡張機能側の import は一括で新しい名前に書き換え、旧名 alias は残さない。

core は `wxt`・extension API・DOM・Node API・`__SAKUTTO_FAKE_ENGINE__`・`import.meta.env`・`?worker`・`?raw` に依存しない。

### 5.2 `@sakutto/models`

model weight と OCR asset の管理。

- PLaMo model catalog
- OCR bundle catalog
- resumable download
- SHA-256 / size / revision verification
- `ModelManager` / `AssetManager`
- `ModelFileStore` interface

environment adapter は subpath にする。

- `@sakutto/models/browser`: OPFS store、File System Access API store
- `@sakutto/models/node`: Node filesystem store

`ModelFileStore` に optional な `pruneStalePartFiles?` capability を足し、`instanceof SharedFolderModelFileStore` による分岐を消す。挙動は変えない。

`OpfsModelFileStore.open` から `isFirefoxBuild()` を除去し、`open({ persist: boolean })` のように明示引数にする。拡張機能は Firefox のときだけ今どおり `persist: true` を渡し、Chrome では `navigator.storage.persist()` を呼ばない挙動を維持する。

Node adapter の `read()` は `fs.openAsBlob` を使い、1.8 GB の model を memory に載せない。server runtime 利用時は model は server が持つので、Node で models package が要る主な用途は GGUF を download して llama-server に渡すことである。その用途向けに `models.path(id)` または同等の file path API を検討する。

### 5.3 model download と license

model 本体は npm package に含めない。0.8B で約 546 MB、2B で約 1.8 GBあるため、library に同梱するものではない。OCR model も明示 download にする。

PLaMo 3 Translate は PLaMo Community License で提供される。個人・学術利用は登録不要だが、商用利用には PFN への事前登録と直近会計年度の所得または売上高 10 億円以下という条件があり、条件を超える場合は別途商用 license が必要である。library が pinned URL からの download を提供する以上、この条件を API と document に入れる。

- PLaMo の `download()` には `acceptLicense: 'plamo-community'` のような明示引数を必須にする。
- license に同意していない caller は download できない。
- 既存 GGUF を caller が supply する path は download を伴わない。
- README 冒頭で license 条件と weights を再配布しないことを説明する。
- 拡張機能の existing consent flow は変えない。拡張機能は内部で同じ明示同意を渡す。

### 5.4 `@sakutto/runtime-wllama`

patched wllama を browser / worker で動かす adapter。

- backend selection（WebGPU / CPU）
- wllama runtime factory
- WebGPU failure detection / fallback
- wasm / worker / pthread / compat asset の読み込み

asset URL 解決は注入可能にするが、外部利用者向けには `assetBaseUrl` 1 個で済む API にする。asset は same-origin 配置を既定にする。拡張機能は自分の packaged assets を使い、extension の CSP と store package 要件を変えない。

`loadWllamaModule` の「拡張機能 origin 以外の URL は拒否」する安全 guard を弱めない。拡張機能側は今と同じ検査を自分の resolver に持つ。外部 app では same-origin asset か明示した trusted asset base を使う。

#### COOP/COEP と CSP

拡張機能は manifest で COEP `require-corp` / COOP `same-origin` と `wasm-unsafe-eval` を持つ。外部 Web アプリでは、cross-origin isolated でないとマルチスレッド版を使えず compat（単スレッド）に落ちて遅い。README と `createWllamaRuntime` の error/warning で必要 header を示し、`examples/web-vite` にも設定を入れる。

### 5.5 `@sakutto/ocr` と `@sakutto/ocr/web`

`@sakutto/ocr` は pure pipeline。

- detection preprocessing
- DB decode
- CTC decode
- recognition preprocessing
- horizontal / vertical reading order
- `ImageDataLike` / `OcrResult` types

`@sakutto/ocr/web` は WarpOCR adapter。

- WarpOCR engine の読み込み
- detector / recognizer model の読み込みと実行
- WebGPU opportunistic use と WASM fallback
- model bytes を `@sakutto/models` から読む

image decode は利用側に残す。browser なら canvas、Node なら sharp 等、環境によって最適解が違うため。OCR pipeline は `ImageDataLike` を受け取る形を維持する。

`?raw` で読んでいる OCR dictionary は package 内で直接 import せず、引数または asset として渡す。OCR 実行エンジンはゼロ依存の `warpocr` npm package を通常の dependency として同梱し、外部の WASM/JS asset は不要にする（1.15.0 から。それ以前は `onnxruntime-web` を peer dependency にしていた）。

## 6. 拡張機能側に残すもの

以下は product-specific であり、公開 core に入れない。

- WXT entrypoints
- popup/options/onboarding UI
- extension messaging / offscreen document / service worker lifecycle
- site-specific DOM scanning/rendering
- captions integration
- Gmail / Outlook integration
- Chrome built-in translator routing
- license consent UI
- shared folder permission UX
- settings storage schema
- PDF reader product UI

これらは公開 API を汚さないよう、拡張機能側の composition root に残す。extension は「core の特別な consumer」になる。

`local-server/client.ts` の `Settings` 依存、`ocr/host.ts` / `codec.ts` の offscreen protocol 依存は公開 package に持ち込まない。必要な値は plain config として渡す。

## 7. 公開 API 案

低レベルの building block と、簡単に始められる高レベル facade の両方を出す。framework には依存しない。

### 7.1 翻訳の基本形

```ts
import { createTranslator, MemoryTranslationCacheStore } from '@sakutto/core';

const translator = createTranslator({
  runtime,
  cache: { store: new MemoryTranslationCacheStore(), modelId },
});

for await (const chunk of translator.translate([{ id: 'intro', text: 'Hello, world.' }], {
  tgt: 'ja',
  glossary: [{ source: 'Sakutto', target: 'サクット' }],
})) {
  // textDelta / final / error
}
```

外部利用者向けには `tgt` だけ必須にする。`form` は `'polite'`、`priority` は `0`、`signal` は optional とする。内部 engine の型は厳格なまま保ち、facade で既定値を埋める。

短文向けには以下を用意する。

```ts
const text = await translator.translateText('Hello, world.', {
  tgt: 'ja',
});
```

`translateText` は error chunk を返さず reject する。stream API を使う利用者向けには `collectTranslation()` helper と、`restart`・`error: true`（`final` に原文が入る）の意味を説明する。

`TranslationChunk.engine` と `EngineKind = 'plamo' | 'chrome'` は拡張機能の routing 事情なので、公開 API からは `chrome` を外すか、`engine` を返さない形にする。

### 7.2 モデル管理の基本形

```ts
import { createModelManager, DEFAULT_MODEL_ID } from '@sakutto/models';
import { openOpfsModelStore } from '@sakutto/models/browser';

const store = await openOpfsModelStore('my-app', { persist: false });
const models = createModelManager({ store });

await models.download(DEFAULT_MODEL_ID, {
  acceptLicense: 'plamo-community',
  signal,
  onProgress(progress) {
    // 利用アプリが進捗 UI を出す
  },
});

const modelFile = await models.open(DEFAULT_MODEL_ID);
```

`models` は runtime を load しない。`models.open(id)` は検証済み Blob/path を返し、runtime を作るのは runtime package か利用アプリである。load の合成だけを行う便利 facade は別に用意する。

### 7.3 browser 向けの短い入口

browser app 向けには runtime-wllama 側に合成 facade を置く。

```ts
import { createBrowserTranslator } from '@sakutto/runtime-wllama';

const translator = await createBrowserTranslator({
  store,
  assetBaseUrl: '/sakutto-wllama/',
  acceptLicense: 'plamo-community',
});

const text = await translator.translateText('Hello, world.', { tgt: 'ja' });
```

この facade は内部で models + wllama runtime + core translator を合成する。進捗 UI・license consent・download timing は利用アプリの責任だが、明示引数なしに download は始まらない。

### 7.4 OCR の基本形

```ts
import { createOcrRuntime } from '@sakutto/ocr/web';

const ocr = await createOcrRuntime({
  store,
  tier: 'standard',
});

await ocr.install({ signal, onProgress });

const result = await ocr.recognize(imageDataLike, { signal });
// result.regions / result.lines / result.text
```

## 8. 保存データと cache の互換性

以下は既存ユーザーのデータそのものであり、移動で 1 文字も変えない。定数と golden test で固定する。

- cache key format: `v2|model|backend|src|tgt|form|glossary|sha256(text)`
- IndexedDB の DB name / store name
- OPFS directory name
- manifest JSON の形
- `.part` file の命名規則
- model directory / file path
- cache key に使う同期 `sha256Hex` の出力

cache key が変わると cache 全消し、OPFS path が変わると 546 MB〜1.8 GB の model再 download になる。移動 PR ではこれらを後方互換の最重要対象として扱う。

## 9. 移行順序

### Phase 0: 境界を直すだけの PR

`packages/` に移す前に、`src/` 内で次を行う。すべて挙動不変。

- `sha256Hex` を model ではなく core 候補側へ移し、cache が models に依存しないようにする。
- `ModelManager` から runtime load の責務を分離する設計を決め、公開 API では `open()` が検証済み Blob/path を返す形にする。
- `ModelFileStore` に `pruneStalePartFiles?` capability を足し、`instanceof` 分岐を消す。
- `ModelStatus` / `ModelState` を models 側へ、UI 判定関数を extension 側へ分ける。
- `__SAKUTTO_FAKE_ENGINE__` を package 候補から除き、fake runtime は composition root から注入する。
- `OpfsModelFileStore.open` の `import.meta.env` 依存を引数に置き換える。
- `?worker` の sha256 worker を factory 注入または標準的な `new Worker(new URL(...))` に置き換える。
- OCR dictionary の `?raw` import を asset 引数に置き換える。
- server runtime / OCR host から extension settings と offscreen protocol への依存を外す。

### Phase 1: package skeleton と pure core の移動

- pnpm workspace に `packages/*` を追加する。
- `@sakutto/core` を作る。
- engine types/errors/prompt/text/queue/cache/glossary/language/server runtime を移す。
- package を TS source から直接 consume する。
- test mock の module path を grep で確認する。`vi.mock('@/engine/model/shared-folder')` のような path mock が黙って効かなくなる事故を防ぐ。

### Phase 2: translation engine の移動

- 現在の `InBrowserEngine` を `SakuttoTranslationEngine` として移す。
- `LlamaRuntime`・scheduler・local server runtimeを core に統合する。
- offscreen host と background broker は extension 側に残す。

### Phase 3: model management の移動

- catalog / integrity / downloader / sha256 / ModelManager / AssetManager を移す。
- OPFS adapterを `@sakutto/models/browser` に置く。
- shared folder behavior は extension-specific adapter として拡張機能側に残す。

### Phase 4: OCR の移動

- pure OCR pipeline を `@sakutto/ocr` に移す。
- ONNX Runtime Web adapter を `@sakutto/ocr/web` に移す。
- asset URL 解決を注入型に変える。

### Phase 5: 公開 API・docs・examples

- `examples/web-vite`
- `examples/node-server`
- README / privacy guide / backend別 optimization matrix
- license / third-party notices の整理
- npm publish workflow

5 package は Changesets の fixed グループとして同じ version に揃え、export surface を絞る。library に影響する変更には changeset を追加する。このフォークでは npm 公開フロー（`publish-libraries.yml` / `libs-v*` タグ公開）は実施しない。拡張機能の `pnpm release` はルートの `package.json` だけを上げ、library の version は変えない。

### Phase 6: PDF core

PDF は core が安定してから行う。最初は PDF rendering ではなく layout/translation fitting から切り出す。Sakutto PDF reader への回帰 risk が最も高いので、公開を急がない。

## 10. 検証計画

### 10.1 golden tests

移行前に、現在の実装で以下を fixture 化する。

- 同じ入力 segments に対する PFML3 prompt
- batching 境界
- textDelta/final の sequence
- cancellation / restart semantics
- cache key format と実値
- IndexedDB / OPFS / manifest / `.part` naming
- glossary merge 結果
- OCR reading order

移行後は同じ fixture を package test と extension test の両方で回す。

### 10.2 拡張機能が変わっていないことの確認

- manifest diff がないこと
- `.output/chrome-mv3` と firefox の成果物を `scripts/compare-extension-builds.ts` で比較し、chunk 分割・ファイル一覧・サイズが意図どおりであること
- content script に engine コードが混入して肥大化していないこと
- `pnpm bench:equality --check` が通ること
- onboarding / popup / settings の操作手順が変わっていないこと
- model storage path が変わっていないこと
- shared folder semantics が変わっていないこと
- fake-engine e2e が通ること
- performance benchmark に有意な悪化がないこと

manifest diff だけでは不十分である。移動だけの Phase では artifact 比較を合格条件にする。

### 10.3 package consumer test

workspace link だけでなく、`pnpm pack` した tarball を別プロジェクトに install して検証する。

- Node ESM import できる
- type declarations が解決できる
- browser bundler が wasm/worker asset を解決できる
- OCR package が外部の WASM/JS asset を必要としない

## 11. 速度と最適化の公開方針

`refillsFreeSlots` は WebGPU かつ 16 slot のときだけ staged、local server は pool である。16 slot 自体が NVIDIA + patched wllama integer shader 前提で、RTX 4090 でしか計測していない。README に backend ごとの最適化条件を表にする。

server runtime は `temperature: 0`、raw `/v1/completions`、PFML3 stop token 前提。`parallel` は server の slot 数と合わせないと速くならない。`CONTEXT_TOKENS = 2048` 固定も server 側 `--ctx-size` と合わせる必要がある。設定例を docs に入れる。

## 12. patched wllama の配布

拡張機能は `pnpm build:wllama`（Docker）で作った `vendor/wllama/dist` を `verify-wllama.mjs` で検証して同梱する。このフォークでは upstream の npm 公開フロー（`libs-vX.Y.Z` タグ、`publish-libraries.yml`、OIDC trusted publishing など）は実施しない。OCR エンジンはゼロ依存の `warpocr` package で、`@sakutto/ocr` の dependency として npm から入る。

## 13. 主な risk と対策

| Risk                               | 影響                                      | 対策                                                                               |
| ---------------------------------- | ----------------------------------------- | ---------------------------------------------------------------------------------- |
| wllama assets の packaging         | 外部 app で worker/wasm が解決できない    | `assetBaseUrl` API、same-origin 既定、packed consumer smoke test                   |
| COOP/COEP 不足                     | 外部 app が単スレッド compat に落ちて遅い | README・runtime warning・example で必須 header を示す                              |
| 二重実装による divergence          | extension と library で挙動がズレる       | copy ではなく move。extension も同じ package を import する                        |
| public API を固めすぎる            | 後で直せない                              | Changesets の fixed グループで同じ version に揃え、export を最小化する             |
| Node native runtime を過剰約束する | 速度・互換性の期待を裏切る                | v1 は server runtime/custom runtime。native Node は別検証                          |
| PDF を早期に入れすぎる             | 大規模回帰                                | core 安定後、optional package として段階移行                                       |
| license/notice 漏れ                | OSS 公開できない                          | `acceptLicense` を必須化し、weights は再配布しない。notices を release gate にする |
| model download の責任境界が曖昧    | 利用アプリが意図しない通信/容量消費をする | download は explicit API。翻訳時の暗黙 download はしない                           |
| cache/storage 互換の破壊           | cache 全消し、model再 download            | golden test で format/path/name を固定する                                         |

## 14. 代替案との比較

### A. 単一 package `sakutto` に全部入れる

簡単だが、browser extension 固有の依存まで入りやすく、Node で使いにくい。重い assets まで依存になる。不採用。

### B. hosted backend API を作る

導入は楽だが、テキストが外部に出る。Sakutto の local-first の価値と矛盾し、運用・課金・責任も増える。不採用。

### C. runtime-agnostic core + environment adapters

推奨。Sakutto の最適化を最大限再利用しつつ、browser・Node・server の違いを adapter に閉じ込められる。拡張機能も同じ core を使うので divergence を防げる。

## 15. 結論

この切り出しは可能で、現在のコードはかなりその方向に向いている。最も安全な設計は、**環境非依存の翻訳 core を中心に据え、モデル管理・wllama・OCRを adapter として分け、拡張機能本体もその consumer にする**ことである。

公開するのは `@sakutto/core`・`@sakutto/models`・`@sakutto/runtime-wllama`・`@sakutto/ocr`・`@sakutto/pdf` の 5 package とし、Changesets の fixed グループで同じ version に揃え、拡張機能とは独立して semver でリリースする。`src/` 内で依存を解いてから `packages/` へ移し、TS source を直接 consume するため開発手順は増えない。拡張機能の操作や挙動を変えずに、Sakutto が蓄積した batching、glossary、PFML3、長文処理、優先度制御、破損出力対策、download/verify、OCR reading order を他のアプリから使えるようにする。
