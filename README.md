> このリポジトリは [jammaru/sakutto](https://github.com/jammaru/sakutto) をベースとしています。

<div align="center">
  <img src="public/icon/128.png" width="88" alt="Sakutto icon">
  <h1>Sakutto</h1>
  <p><strong>Translate pages, PDFs, videos, and the text you type — locally, with PLaMo.</strong></p>
  <p>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="License: MIT"></a>
    <a href="https://github.com/yuzolabs/yu-sakutto-fork/releases/latest"><img src="https://img.shields.io/github/v/release/yuzolabs/yu-sakutto-fork?label=release" alt="Latest release"></a>
    <a href="https://github.com/yuzolabs/yu-sakutto-fork/stargazers"><img src="https://img.shields.io/github/stars/yuzolabs/yu-sakutto-fork?style=flat&logo=github" alt="GitHub stars"></a>
  </p>
  <img src="docs/images/readme/en/hero-page-translation.jpg" width="900" alt="Sakutto translating a page in place, with the popup open">
</div>

Sakutto is an unofficial Chrome and Firefox extension that translates web pages, PDFs (including scans), images, video captions, selections, and the text you type — on your device. The default engine is [PLaMo 3 Translate](https://huggingface.co/pfnet/plamo-3-translate-0.8b-GGUF), running through a pinned [wllama](https://github.com/ngxson/wllama) build on WebGPU or CPU.

For PLaMo's 53 languages, every translated line comes from PLaMo. On Chrome, Chrome's built-in translator is used only for the 11 extra targets PLaMo cannot produce. Firefox uses PLaMo only. There is no account, no advertising, and no telemetry. Built with PLaMo. Not affiliated with Preferred Networks, Inc.

## Contents

- [Why Sakutto](#why-sakutto)
- [Features](#features)
- [Install](#install)
- [Shortcuts](#shortcuts)
- [FAQ](#faq)
- [Privacy](#privacy)
- [Permissions](#permissions)
- [Development](#development)
- [Libraries](#libraries)
- [Contributing](#contributing)
- [Contributors](#contributors)
- [Licenses](#licenses)

## Why Sakutto

- **Local-first by default.** Page text, selections, your glossary, and translations stay on your device. There is no analytics or crash reporting.
- **Everything you read and write.** Translate a whole page, a selection, a PDF, video captions, a message box, or the dedicated text page — without switching tools.
- **Layout-aware PDFs.** Columns, tables, captions, and rotated pages keep their structure. Translated text is fitted into the space the source occupied.
- **Free and open source.** MIT-licensed code, no ads, no paid features, and Chrome and Firefox builds.

## Features

<table>
  <tr>
    <td width="54%" valign="top">
      <h3>Whole-page translation and selections</h3>
      <p>Translate a page in place or switch to a bilingual view. Select text for an on-device popup translation, with adjustable text size and a selection panel you can resize by dragging either edge.</p>
      <p>Set a target language per site, turn automatic translation on where you want it, and keep the page in its original language until PLaMo is ready — no draft from another engine.</p>
    </td>
    <td width="46%" valign="top">
      <img src="docs/images/readme/en/hero-page-translation.jpg" width="100%" alt="Sakutto popup on a translated page, with target language and reading style controls">
    </td>
  </tr>
  <tr>
    <td width="54%" valign="top">
      <h3>Type anywhere — or on a dedicated page</h3>
      <p>Focus a message box, textarea, or other editable field and press Alt+T (Option+T on a Mac). A live preview appears above the field; press again or Ctrl+Enter (⌘+Enter) to replace the draft. Restore original puts it back.</p>
      <p>The あA button next to the field does the same, and a dedicated typed-text page handles up to 100,000 characters with a Copy button. Password fields and sites marked never translate are left alone.</p>
    </td>
    <td width="46%" valign="top">
      <img src="docs/images/readme/en/typed-text.jpg" width="100%" alt="Sakutto typed-text page with source and translation side by side">
    </td>
  </tr>
  <tr>
    <td colspan="2" valign="top">
      <h3>Gmail and Outlook message banner</h3>
      <p>On <code>mail.google.com</code> and Outlook on the web (<code>outlook.live.com</code>, <code>outlook.office.com</code>, <code>outlook.office365.com</code>, and <code>outlook.cloud.microsoft</code>), a banner above each expanded message offers to translate that body only when the language differs from your target. The mail site is requested once when you enable the banner from the popup or Settings, like video captions. Nothing runs until you click; × after translation restores the original and hides the banner for that message.</p>
    </td>
  </tr>
  <tr>
    <td width="54%" valign="top">
      <h3>PDF reader translation</h3>
      <p>Browsers draw PDFs in their own viewer, which extensions cannot read. Sakutto reads the file itself, opens it in its own reader, and translates page by page — English papers into Japanese, Japanese documents into English, or any other supported direction.</p>
      <p>The layout is preserved: two-column text stays in two columns, table numbers stay under their headings, and captions stay with their figures. Blocks already in the target language are left as drawn. Pages without a usable text layer are recognized with on-device PP-OCRv6 via <a href="https://github.com/jammaru/WarpOCR">WarpOCR</a>; normal text pages never run OCR.</p>
    </td>
    <td width="46%" valign="top">
      <img src="docs/images/readme/en/pdf-layout.jpg" width="100%" alt="The same two-column PDF page in English and in its Japanese translation">
    </td>
  </tr>
  <tr>
    <td colspan="2" valign="top">
      <h3>Scanned PDF and image OCR</h3>
      <p>PP-OCRv6 recognizes horizontal and vertical Japanese and English on your device. The on-device OCR engine is <a href="https://github.com/jammaru/WarpOCR">WarpOCR</a>. Right-click an image and choose <strong>Translate image with Sakutto</strong> to see its translation and recognized source text in a panel. Cross-origin images use canvas/CORS when possible, with a visible-tab capture fallback granted by that click — no new image-host permission. Settings offers a fast standard OCR bundle (22.9 MB) and a larger high-accuracy bundle (138.6 MB), with resumable downloads and per-tier deletion. To translate text that is not an image element (a canvas, a video frame, a game), choose <strong>Translate screen area</strong> in the popup or <strong>Translate a screen area</strong> in the page’s right-click menu and drag over the text; Esc or right-click cancels. It reads a capture of the visible tab. A shortcut can be assigned in the browser’s shortcut editor (none is set by default).</p>
    </td>
  </tr>
  <tr>
    <td width="54%" valign="top">
      <h3>Video caption translation</h3>
      <p>Translate captions on YouTube (including live) and X while the video plays, with a translated overlay on the player. HTML5 caption tracks and custom caption sites are supported too.</p>
      <p>Caption translation is off until you enable it. A size slider, draggable positions for YouTube and X, a reset button, and a hide-original control keep the overlay out of your way.</p>
    </td>
    <td width="46%" valign="top">
      <img src="docs/images/readme/en/video-captions.jpg" width="100%" alt="Translated captions over a video player">
    </td>
  </tr>
  <tr>
    <td colspan="2" valign="top">
      <h3>X post translation</h3>
      <p>On <code>x.com</code> (Chrome only), Sakutto automatically translates post text (including replies, quoted posts, and "Show more" text), Community Notes, X Articles, and article previews when their language differs from your target, leaving display names, trends, X's interface, polls, other link cards, and image alt text untouched. It is off until you enable it on the setup ready screen or in Settings, which requests access to <code>https://x.com/*</code> only.</p>
      <p>When X displays a Grok translation instead of the original text, Sakutto clicks X's own "Show original" control once per item near the screen (when X's interface is in Japanese or English) and translates the original with PLaMo, without calling X APIs or changing account settings. You can stop and resume it for the current tab from the popup or the page shortcut. Reloading the page starts it again.</p>
    </td>
  </tr>
  <tr>
    <td width="54%" valign="top">
      <h3>Your glossary</h3>
      <p>Keep a global glossary and per-site glossaries so names, product terms, and technical vocabulary come back the way you write them. Each stored list holds up to 5,000 terms, and a translate run can merge up to 10,000.</p>
      <p>Only terms that appear in the current text go into the prompt. Import and export CSV from Settings.</p>
    </td>
    <td width="46%" valign="top">
      <img src="docs/images/readme/en/glossary.jpg" width="100%" alt="Glossary settings with per-site scope and CSV import/export">
    </td>
  </tr>
  <tr>
    <td width="54%" valign="top">
      <h3>Easy Japanese (やさしい日本語)</h3>
      <p>Choose Easy Japanese as a target to turn ordinary Japanese into simpler Japanese — useful for accessibility, public information, and language learners. A Japanese page can be translated into simpler Japanese without leaving the language.</p>
      <p>This target is produced by PLaMo only. Chrome's built-in translator cannot make it, so it is never handed off to Chrome.</p>
    </td>
    <td width="46%" valign="top">
      <img src="docs/images/readme/en/easy-japanese.jpg" width="100%" alt="Settings showing Easy Japanese selected as the target language">
    </td>
  </tr>
  <tr>
    <td width="54%" valign="top">
      <h3>Local OpenAI-compatible server (experimental)</h3>
      <p>Settings can point PLaMo requests at an OpenAI-compatible server on this computer, such as <code>mlx_lm.server</code>, LM Studio, Ollama, or a <code>llama-server</code>-class tool. Only PLaMo models are supported.</p>
      <p>Sakutto sends its PFML3 prompt to raw <code>/v1/completions</code>, or raw <code>/api/generate</code> for Ollama; chat completions are not used. Ollama also requires browser extension origins in <code>OLLAMA_ORIGINS</code>. Accuracy is not guaranteed and output can differ from the built-in engine, including mistranslations. The built-in engine stays the default.</p>
    </td>
    <td width="46%" valign="top">
      <img src="docs/images/readme/en/local-server.jpg" width="100%" alt="Experimental local server settings with mlx_lm.server, LM Studio, and Ollama presets">
    </td>
  </tr>
</table>

## Install

This fork is not published to any browser store. The original Sakutto ([jammaru/sakutto](https://github.com/jammaru/sakutto)) can be installed from its store listings:

- **Chrome Web Store** — [Sakutto - Local AI translation](https://chrome.google.com/webstore/detail/mhlbjjijfkoghmcjndgdimhdlfkhadfl) (Chrome 116 or later).
- **Firefox Add-ons** — [Sakutto - Local AI translation](https://addons.mozilla.org/firefox/addon/sakutto-local-ai-translation/) (Firefox 153 or later).

To use this fork's own build, build it from source as described in [docs/BUILDING.md](docs/BUILDING.md) (for example `pnpm build`) and load the unpacked extension.

**Up and running in three steps:**

1. Install the original Sakutto from your browser's store, or load this fork's unpacked build from source, then pin Sakutto to the toolbar.
2. Open the popup and choose **Translate this page** — or press Alt+A (Option+A on a Mac).
3. Accept the PLaMo licence and let the one-time model download finish. After that, translation runs on your device and works offline.

No account is needed. The model weights are not in this repository or in the extension package.

## Shortcuts

| Action                                          | Windows / Linux              | Mac                                 |
| ----------------------------------------------- | ---------------------------- | ----------------------------------- |
| Translate the page, or restore the original     | Alt+A (Firefox: Alt+Shift+A) | Option (⌥)+A (Firefox: Alt+Shift+A) |
| Switch between replaced text and bilingual text | Alt+B (Firefox: Alt+Shift+B) | Option (⌥)+B (Firefox: Alt+Shift+B) |
| Translate the selection                         | Alt+S (Firefox: Alt+Shift+S) | Option (⌥)+S (Firefox: Alt+Shift+S) |
| Translate the text you are writing              | Alt+T (Firefox: Alt+Shift+T) | Option (⌥)+T (Firefox: Alt+Shift+T) |
| Open the PDF the tab shows in the reader        | Not set — bind one           | Not set                             |
| Translate typed text (on the typed-text page)   | Ctrl+Enter                   | ⌘+Enter                             |

The same actions are in the toolbar popup and the right-click menu. Chrome owns extension shortcuts, so change them in Chrome's editor: the settings page has a **Keyboard shortcuts** panel, and the popup has a **Change shortcuts** link. Firefox uses Alt+Shift+letter by default and opens Firefox's own editor.

Chrome delivers assigned commands even while a text field is focused. If a command is Not set, the popup and options show a notice with a button to `chrome://extensions/shortcuts`; assign it there. Sakutto does not listen for page keydown events as a fallback, because its runtime content scripts are injected only after you invoke the extension. No additional host permission is requested. Alt+D is not a default because Chrome uses it for the address bar.

## FAQ

**Do I need a GPU?**

No. WebGPU is recommended for speed, and Sakutto uses it when the browser and GPU support it. If the GPU does not respond or produces garbled output, Sakutto falls back to CPU and says so. CPU translation works everywhere but is slower; Firefox extension pages are not cross-origin isolated, so Firefox CPU is single-threaded.

**How big is the model download?**

The default 0.8B Q4_K_M model is about **546 MB**. The standard OCR detector/recognizer bundle is **22.9 MB**, and the high tier is **138.6 MB**. They are downloaded from Hugging Face, verified with pinned SHA-256 digests, and kept in the extension's on-device storage. Downloads can resume after an interruption, and you can delete models and the translation cache from Settings. The [WarpOCR](https://github.com/jammaru/WarpOCR) engine and the OCR dictionary are packaged locally.

**Does my text leave my device?**

No, not by default. Translation runs on your device, and the developer receives no page text, selections, glossary, or translations. The extension's own network requests are the model download, a PDF fetch from the site the tab already shows, and — only if you turn it on — requests to the local server address you set. A URL outside this computer requires an explicit warning confirmation. See [PRIVACY.md](PRIVACY.md).

**Which languages are supported?**

PLaMo 3 Translate supports **53 languages in either direction**, and the source language is detected from the page. The default target follows your browser UI language, falling back to English. **Easy Japanese (`ja-easy`)** is an additional PLaMo-only target.

On Chrome, 11 further targets (cs, da, el, fi, kn, no, pt, ro, sv, tr, uk) are translated only by Chrome's built-in translator. Firefox hides those targets. The interface itself is available in 14 languages: English, Japanese, Korean, Chinese (Simplified and Traditional), Spanish, Portuguese (Brazil), French, German, Italian, Russian, Vietnamese, Thai, and Indonesian.

**Why does a page stay in the original language for a while?**

PLaMo is the only engine used for its languages, so a page waiting for the model keeps its source text instead of showing a draft from Chrome's translator. Chrome's built-in translator is used only for the 11 extra targets above, not as a faster stand-in while PLaMo loads.

**Can I use a local OpenAI-compatible server?**

Yes, as an experimental option. It works with PLaMo models on servers such as `mlx_lm.server`, LM Studio, Ollama, or a `llama-server`-class process. Sakutto uses the PFML3 prompt with raw `/v1/completions`, or Ollama's raw `/api/generate` when Ollama is detected. Ollama must allow browser extension origins in `OLLAMA_ORIGINS`; otherwise it rejects `/api/generate` with 403. On Linux, run `sudo systemctl edit ollama`, add `[Service]` and `Environment="OLLAMA_ORIGINS=chrome-extension://mhlbjjijfkoghmcjndgdimhdlfkhadfl"` for the Chrome Web Store build (use the exact origin Sakutto shows for Firefox or unpacked builds), then run `sudo systemctl daemon-reload && sudo systemctl restart ollama`. macOS and Windows use the same variable with their service/app restart flow; see the [Ollama FAQ](https://docs.ollama.com/faq).

To load the pinned GGUF into Ollama, put this in a file named `Modelfile` next to the GGUF:

```dockerfile
FROM ./plamo-3-translate-0.8b-Q4_K_M.gguf
```

Run `ollama create plamo-translate -f Modelfile`, then enter `plamo-translate` as the model name in Settings. To change the context window, add `PARAMETER num_ctx <size>` to the Modelfile or set `OLLAMA_CONTEXT_LENGTH` before starting Ollama. Sakutto does not send `num_ctx` itself; the default 4096 covers the 2048-token planner budget.

Accuracy is not guaranteed, and translations can differ from the built-in engine. Design notes and model pins: [docs/design/mlx-backend.md](docs/design/mlx-backend.md). Mac timings: [bench/README.md](bench/README.md).

**What happens with PDFs?**

Open a PDF and choose **Translate this PDF** from the popup or right-click menu. Sakutto fetches the file the tab is showing, opens it in its own reader, and translates it there. The temporary copy stays inside the extension and is deleted when the reader tab closes; a leftover from a crash is removed within a day. Scanned pages without a usable text layer are recognized with the on-device [WarpOCR](https://github.com/jammaru/WarpOCR) engine and translated.

**Does it work in Firefox?**

Yes, on Firefox 153 or later. The Firefox build uses PLaMo only, with page, selection, and typed-text translation, plus the glossary and Easy Japanese. Firefox uses Alt+Shift+letter shortcuts by default. See [docs/FIREFOX.md](docs/FIREFOX.md) for the manual checklist and known platform limits.

## Privacy

Translation runs on your device by default. Sakutto does not send page text, selections, your glossary, or translations to the developer. There is no account, no advertising, no analytics, and no telemetry. The built-in engine's own network request is the model download from Hugging Face. On Chrome and Edge, first-run preselects a shared model folder; browser storage remains one click away. Firefox stores the model in browser storage, and can copy official models from a shared folder once; copied files are checked by size and SHA-256. Choosing a shared folder on Chromium moves verified models into it, and switching back to browser storage copies them into the browser without deleting the folder files. Grant access from the Settings tab. In Edge, choose “Ask every time I access”; in Chrome, choose “Allow on every visit” (Japanese Chrome: 「サイトアクセス時は常に許可」; Japanese Edge: 「アクセスするたびに確認する」; equivalent to Chrome’s “Allow on every visit”; despite the name, no later prompts). A one-click re-grant may sometimes be needed. That folder stays on this computer. Existing users who already use a folder keep it.

The built-in engine's own network traffic is limited to:

- the PLaMo and PP-OCRv6 model downloads from Hugging Face;
- the PDF file, fetched from the site the tab is already showing, with that tab's cookies;
- requests to an experimental local server, only when you enable it and only to the address you set.

The model file is not bundled. You can remove it and clear the translation cache in Settings. Read the full policy in [PRIVACY.md](PRIVACY.md).

## Permissions

| Permission         | Why it is requested                                                                    |
| ------------------ | -------------------------------------------------------------------------------------- |
| `storage`          | Saves the target language, reading style, glossary, and other settings.                |
| `unlimitedStorage` | Keeps the downloaded model and the translation cache on the device.                    |
| `offscreen`        | Runs the translation runtime in a document whose workers outlive the service worker.   |
| `activeTab`        | Reads the current page after you open the popup or use a command.                      |
| `scripting`        | Injects the content script into the active tab after you ask for a translation.        |
| `contextMenus`     | Adds page, selection, image, screen-area, and PDF translation to the right-click menu. |

The release package asks for no install-time host permissions. Optional host permissions (`https://*/*` and `http://*/*`) are requested only when you turn on automatic translation for a site, enable video captions, add a custom caption site, enable the Gmail/Outlook mail banner, or enable X post translation (which requests `https://x.com/*` only). Nothing is granted for every site at install time. The PDF reader adds no permission: it reads the file from the origin the `activeTab` grant already covers. A PDF on a GitHub preview page may need the optional all-sites grant because GitHub redirects the file to its download host. Access to a local server is also optional.

## Development

Requirements: **Node.js 24+**, **pnpm 12**, and Docker for the bundled wllama build.

```bash
pnpm install
pnpm build:wllama   # once, with Docker; see docs/BUILDING.md
pnpm verify:wllama
pnpm build          # .output/chrome-mv3
pnpm build:firefox  # .output/firefox-mv3
```

<details>
<summary><strong>Build and package details</strong></summary>

`pnpm build:wllama` compiles the pinned wllama commit `d275dac` inside the `emscripten/emsdk:4.0.20` container. The wasm, workers, and model weights are not committed. `pnpm build` and `pnpm zip` refuse to run until that build has been verified. `pnpm zip` also checks that the package contains the runtime and licence texts, and that it does not contain model weights, source maps, or install-time host permissions.

```bash
pnpm dev            # development build
pnpm lint
pnpm format:check
pnpm typecheck
pnpm test
pnpm test:e2e       # local fixtures; does not download the model
pnpm zip            # Chrome zip in .output
pnpm zip:firefox    # Firefox zip
```

`pnpm build` copies the pinned `pdfjs-dist` build into the package first (`pnpm pdfjs` runs that step alone). The reader loads it from a packaged file because pdf.js resolves its worker, CMaps, standard font substitutes, and the WebAssembly modules for its image decoders and colour management relative to itself.

`pnpm test:e2e` builds a test package into `.output/fixture/chrome-mv3`, separate from the release build in `.output/chrome-mv3`. That package translates inside the page; the release build does not include the test translator.

`pnpm icons` regenerates the PNG icons from `scripts/generate-icons.mjs`. `pnpm i18n:check` compares every catalog in `public/_locales` against English for missing keys, placeholder tokens, and empty messages. `pnpm i18n:draft <catalog> <language>` drafts a catalog with the same PLaMo model the extension ships. Both are described in [docs/TRANSLATING.md](docs/TRANSLATING.md).

</details>

<details>
<summary><strong>Page benchmarks</strong></summary>

`pnpm bench` loads the built extension in headless Chromium (Playwright's Chrome for Testing build, because branded Chrome refuses `--load-extension`) and translates four fixed local pages with the real 0.8B model: a long article, a news article, a docs page, and a client-rendered page. It also runs a short engine probe for time to first token and output speed. Pass `--pages-only`, `--engine-only`, or `--sweep` (thread, context, and batch sizes). The model is cached under `bench/.cache/` after a SHA-256 check. Build with `SAKUTTO_E2E_REAL=1 pnpm build` first so the harness can script the local pages; that writes the extension to `.output/fixture/chrome-mv3` (separate from `.output/chrome-mv3`), and `pnpm bench` loads it from there. Results are written to `bench/results/`.

`pnpm bench:mock` and `pnpm bench:live` measure whole pages the way a reader experiences them, on 10 fixtures in [bench/pages](bench/pages) that each isolate a different cost (a long article, a short lead with a long tail, many short cards, one very long paragraph, a sidebar, mixed UI, a headline inside the article header, late-mounted content, a dense table with short links, and a 1,200+ block manual). Every run appends to `bench/history/pages.jsonl`, so a later commit can be diffed against an earlier one on the same pages. `pnpm bench:serve` opens those fixtures in your own browser. See [bench/README.md](bench/README.md) for the metrics, the mock-versus-live distinction, and how to add a fixture.

</details>

<details>
<summary><strong>PDF layout bench</strong></summary>

`bench/pdf/paper.html` is an original two-column academic paper written for this repository, and `scripts/bench/build-pdf-fixtures.ts` prints it to `bench/pdf/paper.pdf` with a real text layer (font subsets, per-glyph positions, a table, and a figure), plus `bench/pdf/scan.pdf`, the same layout as one bitmap per page with no text layer. Both are committed: they are our own text, so they are small and stay under the MIT licence.

Layout quality is checked at two speeds:

- **Fast, in CI.** `pnpm test` runs synthetic pages (two-column prose, display equations, figure labels versus axis ticks, tables, listings, running footers, image-only pages) through the same cut, fit, and overlap rules the reader uses, with a deterministic stub translator that expands like Japanese. No model is loaded. `pnpm bench:pdf:layout` runs that path on the committed PDF fixtures; it should finish in a few seconds.
- **Slow, on a machine with the model.** `pnpm bench:pdf` loads the built extension, opens a fixture through the real `pdf:open` path, and translates with PLaMo. Use `--pages N` to bound a long file, `--shot-page N` to screenshot one page, and `--keep-cache` to reuse translations already in the profile.

```bash
pnpm test                 # includes the layout-only PDF checks
pnpm bench:pdf:layout     # committed fixtures, stub translator, no model
pnpm bench:build:live     # the build the live bench loads
pnpm bench:pdf            # 8 threads, real model
pnpm bench:pdf --threads 4
pnpm bench:pdf --page scan   # the bitmap fixture, which must report no text
pnpm bench:pdf --keep-cache  # reuse translations already in the profile
```

**One model, downloaded once.** The profile at `bench/.cache/pdf-profile` keeps what the extension stored in it, so the 546 MB model is fetched on the first run and loaded from disk afterwards; a later run prints `loaded from the profile` and requests nothing. The extension is always staged at `bench/.cache/ext-live` because an unpacked extension's ID comes from its path, and its private file system is keyed by that ID — loading a build from a second path would put a second copy of the model in the same profile. The run reports how many copies it found (`1 copy of the model on disk`) and warns when it is more. Delete the profile directory to start from nothing.

</details>

## Libraries

Reusable parts of Sakutto are published on npm as separate `@sakutto/*` packages, so other applications can use only the pieces they need. The browser extension remains the main product.

| Package                                                                            | Purpose                                                                                                                         |
| ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| [`@sakutto/core`](https://www.npmjs.com/package/@sakutto/core)                     | Runtime-independent PLaMo translation pipeline for Sakutto: prompts, batching, scheduling, caching, and a local-server runtime. |
| [`@sakutto/models`](https://www.npmjs.com/package/@sakutto/models)                 | Verified PLaMo and PP-OCRv6 model downloads with resumable storage adapters for Sakutto.                                        |
| [`@sakutto/runtime-wllama`](https://www.npmjs.com/package/@sakutto/runtime-wllama) | Browser runtime for running PLaMo GGUF models with Sakutto's patched wllama build.                                              |
| [`@sakutto/ocr`](https://www.npmjs.com/package/@sakutto/ocr)                       | Pure PP-OCRv6 pipeline and [WarpOCR](https://github.com/jammaru/WarpOCR)-based browser engine for Sakutto.                      |
| [`@sakutto/pdf`](https://www.npmjs.com/package/@sakutto/pdf)                       | Pure PDF layout and text fitting helpers extracted from Sakutto's PDF reader.                                                   |

| Use case                              | Install                                                             |
| ------------------------------------- | ------------------------------------------------------------------- |
| Browser translation with PLaMo        | `npm install @sakutto/core @sakutto/models @sakutto/runtime-wllama` |
| Browser OCR with PP-OCRv6             | `npm install @sakutto/core @sakutto/models @sakutto/ocr`            |
| OpenAI-compatible local server client | `npm install @sakutto/core`                                         |
| PDF layout and text fitting helpers   | `npm install @sakutto/pdf`                                          |

See the runnable [examples](examples/) for browser and Node.js setups. The package code is MIT-licensed, but model weights are not included; PLaMo remains under the PLaMo Community License, which users must review and accept before a model download.

Each package has its own README under [`packages/`](packages/) (`packages/<name>/README.md`); the design rationale is in [`docs/design/core-library.md`](docs/design/core-library.md). All five packages share one semver and are versioned independently from the extension with Changesets, then released from a `libs-v*` tag; see [`docs/RELEASING.md`](docs/RELEASING.md).

## Contributing

Issues are welcome, and pull requests are very welcome. Open an [Issue](https://github.com/yuzolabs/yu-sakutto-fork/issues) first, then a pull request for that Issue if you can — that path is fully welcome, and an Issue by itself is also enough. Please use the issue forms and do not paste private page content. Send usage questions to the [Question issue form](https://github.com/yuzolabs/yu-sakutto-fork/issues/new/choose).

- [CONTRIBUTING.md](CONTRIBUTING.md) (日本語: [CONTRIBUTING.ja.md](CONTRIBUTING.ja.md))
- [Code of Conduct](CODE_OF_CONDUCT.md)
- [SECURITY.md](SECURITY.md)
- [docs/TRANSLATING.md](docs/TRANSLATING.md) for interface translations

## Contributors

Thank you to everyone who has contributed to Sakutto. Issues and pull requests are very welcome — see [CONTRIBUTING.md](CONTRIBUTING.md) to get started.

<a href="https://github.com/sabopura"><img src="https://github.com/sabopura.png?size=120" width="60" height="60" alt="sabopura" title="sabopura"></a>
<a href="https://github.com/Seyamalam"><img src="https://github.com/Seyamalam.png?size=120" width="60" height="60" alt="Seyamalam" title="Seyamalam"></a>
<a href="https://github.com/TKY-27"><img src="https://github.com/TKY-27.png?size=120" width="60" height="60" alt="TKY-27" title="TKY-27"></a>
<a href="https://github.com/4ltena"><img src="https://github.com/4ltena.png?size=120" width="60" height="60" alt="4ltena" title="4ltena"></a>
<a href="https://github.com/kiyoka"><img src="https://github.com/kiyoka.png?size=120" width="60" height="60" alt="kiyoka" title="kiyoka"></a>
<a href="https://github.com/KuljeetSinghXDA"><img src="https://github.com/KuljeetSinghXDA.png?size=120" width="60" height="60" alt="KuljeetSinghXDA" title="KuljeetSinghXDA"></a>
<a href="https://github.com/RateteDev"><img src="https://github.com/RateteDev.png?size=120" width="60" height="60" alt="RateteDev" title="RateteDev"></a>
<a href="https://github.com/jyhro"><img src="https://github.com/jyhro.png?size=120" width="60" height="60" alt="jyhro" title="jyhro"></a>
<a href="https://github.com/fuu-6666"><img src="https://github.com/fuu-6666.png?size=120" width="60" height="60" alt="fuu-6666" title="fuu-6666"></a>

## Licenses

- **Project code:** MIT. See [LICENSE](LICENSE). Copyright 2026 jammaru.
- **PLaMo 3 Translate:** PLaMo Community License. The texts are in `licenses/PLaMo-Community-License-ja.txt` and `licenses/PLaMo-Community-License-en.txt`, and the same copies are packed into the extension. Personal and academic use needs no registration. Under Article 3, commercial use is allowed only with prior registration on PFN's form (<https://forms.gle/mTL8tBLrMYXKNZD56>) and income or sales for you or your affiliates of no more than 1 billion yen in the most recent fiscal year; otherwise commercial use needs a separate commercial licence from PFN. This repository's MIT licence covers Sakutto's own code, not the model weights.
- **pdf.js (`pdfjs-dist`):** Apache-2.0. The packaged copy is pinned in `package.json`, its files and SHA-256 hashes are recorded in `public/vendor/pdfjs/pdfjs-build.json`, and its licence is packed with the CMaps' and standard fonts' own licences.
- **WarpOCR (`warpocr`):** MIT. The on-device OCR engine is [WarpOCR](https://github.com/jammaru/WarpOCR); see [NOTICE](NOTICE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
- **llama.cpp, wllama, the Emscripten runtime, the Dawn WebGPU library, and Svelte:** see [NOTICE](NOTICE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
- `scripts/bench/fixtures/kyoto.html` is a CC BY-SA 4.0 Wikipedia derivative. It is not covered by the MIT licence and is not part of the extension package.

Japanese documentation: [README.ja.md](README.ja.md).
