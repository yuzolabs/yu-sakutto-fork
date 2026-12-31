# Page translation bench

A durable way to answer one question: **did translating a page get faster than it was at the
last commit?**

It loads the unpacked Chrome MV3 extension in Chromium through Playwright, opens the same set of
fixture pages a user would open, asks for a page translation the way the popup and the `Alt+A`
shortcut do, and records the timings into `bench/history/pages.jsonl`. Because every run appends
to the same file, a run after a speed change can be compared with the run before it on identical
pages.

Speed is the project's first product value, so the numbers are kept rather than printed once.

## The pages

The fixtures are plain standalone HTML with no external requests, so they render anywhere.

**To translate one yourself, serve them** — the extension only runs on `http:`/`https:` pages,
so a `file://` tab will render the page but Sakutto will not attach to it:

```sh
pnpm bench:serve            # http://127.0.0.1:4180/ lists every fixture
```

Or open any file under `bench/pages/` in a static server of your choice. Then press `Alt+A` (or
use the popup) with the unpacked extension loaded.

- `bench/pages/long-article.html` — the headline page
- `bench/pages/first-paragraph-then-long-tail.html`
- `bench/pages/many-cards.html`
- `bench/pages/single-long-paragraph.html`
- `bench/pages/model-card-sidebar.html`
- `bench/pages/mixed-ui.html`
- `bench/pages/headline-in-header.html`
- `bench/pages/late-mount-spa.html`
- `bench/pages/table-and-links.html`
- `bench/pages/huge-1200-blocks.html`

| Page                             | Pattern                                                                                                  | Bottleneck it isolates                                                                                                                                                           |
| -------------------------------- | -------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `long-article`                   | Long research/news article, 22 paragraphs in 4 sections, plus a sidebar                                  | Sustained prefill and decode over realistic prose. **The headline page** for the two summary numbers.                                                                            |
| `first-paragraph-then-long-tail` | A one-sentence lead, then 16 paragraphs                                                                  | The "first paragraph appears quickly while the rest is still going" split. A change that shortens the lead but lengthens the tail shows up here instead of hiding in an average. |
| `many-cards`                     | 12 cards, each a kicker + heading + paragraph + meta line                                                | Per-block overhead: batching, packing and scheduling many tiny blocks instead of raw token throughput.                                                                           |
| `single-long-paragraph`          | One paragraph of ~2,900 characters                                                                       | The sentence splitter and chunk scheduling. The block cannot finish until its last chunk lands.                                                                                  |
| `model-card-sidebar`             | README prose in the main column, short metadata labels in a sidebar                                      | Chrome/metadata prioritisation against body copy, plus a sidebar the old collector dropped.                                                                                      |
| `mixed-ui`                       | Settings screen: navigation, labels, help paragraphs, values, buttons                                    | Mixed short/long blocks where most text is small — the everyday app UI case.                                                                                                     |
| `headline-in-header`             | A post whose `<h1>` sits in the article's own `<header>`, under a sticky top bar, beside a metadata list | Whether the title and the first paragraphs fill the first screen before labels and the rest of the body.                                                                         |
| `late-mount-spa`                 | Content injected 1.2 s after first paint, plus a `pushState` link                                        | Rescanning, the mutation observer, and whether late blocks reuse a warm runtime.                                                                                                 |
| `table-and-links`                | 40-row service directory table with inline code/links and repeated short labels                          | Batch packing, placeholder overhead, and single-word label quality (`Docs`, `API`, `Status`).                                                                                    |
| `huge-1200-blocks`               | 100-section manual with over 1,200 blocks                                                                | Viewport-first prioritization, DOM scan slicing, scroll-jump cancellation, and long-document memory stability.                                                                   |

Every fixture is original English prose written for this repo. No article text is copied from
Anthropic, Hugging Face or Wikipedia, so the fixtures stay under the project's MIT license and
outside the package-audit rules for the CC BY-SA `kyoto.html` page.

Blocks the bench follows carry `data-bench-id` and `data-bench="prose|heading|ui|code"`. The
recorder only reads the DOM; the extension translates through its normal content script, so a
recorded run is a real user-visible run.

## Running it

Both modes need a Chromium that Playwright can drive (`pnpm exec playwright install chromium`),
because branded Chrome refuses `--load-extension`.

`pnpm bench:build:mock` and `pnpm bench:build:live` both write the extension to
`.output/fixture/chrome-mv3` (separate from the release build in `.output/chrome-mv3`), and
`pnpm bench:mock` and `pnpm bench:live` load it from there (`--extension <dir>` overrides the
path). Because mock and live fixture builds share `.output/fixture/chrome-mv3`, whichever of
`pnpm bench:build:mock`, `pnpm bench:build:live`, or `pnpm test:e2e` ran last is what is on disk;
the page bench checks the built content script and refuses a build of the wrong kind rather than
measuring a stale build.

### Mock mode — default, no model download

```sh
pnpm bench:build:mock      # fake in-page translator, no wasm/model needed
pnpm bench:mock            # ~1-2 min for all ten pages
pnpm bench:mock --only long-article
pnpm bench:mock --samples 3
```

### Live mode — the real PLaMo model and the real runtime

```sh
pnpm build:wllama          # once, needs Docker; see docs/BUILDING.md
pnpm bench:build:live      # SAKUTTO_E2E_REAL=1 build: scripts the local pages, real engine
pnpm bench:live            # downloads the pinned GGUF to bench/.cache/ on first use
```

The GGUF (573 MB) is fetched once, SHA-256 checked, and served to the extension from disk so the
browser never hits the network mid-run. `--model <path>` points at a copy you already have.
`--samples N` repeats every page; the summary reports the median.

Live mode is opt-in exactly like `SAKUTTO_E2E_REAL=1` for `pnpm test:e2e`: it is never part of CI.

### Reading the numbers afterwards

```sh
pnpm bench:history                     # newest run vs the one before it
pnpm bench:history --summary <run>     # rebuild one run's markdown
pnpm bench:history --baseline <a> --compare <b>
```

`bench/results/pages/<run>.md` is written by every run and holds the same tables; the JSONL file is
the source of truth.

`bench/history/pages.jsonl` is what `pnpm bench:history` reads. It starts at `mock-baseline-586254a`
(24 rows, mock mode, 8 pages x 3 samples), recorded on this repository's import commit `586254a`
(Linux x86_64). The previous 50 rows were measured in upstream jammaru/sakutto; their `commit`
fields name commits that are not in this fork. They moved unchanged into
`bench/history/pages-imported.jsonl` and stay there for reference only. Nothing validates or
compares that file. Do not merge those rows back into `pages.jsonl`: the commit-existence test
would fail again.

Firefox cannot be driven by this Chromium harness. Manual Firefox GPU/CPU timings are recorded
in `docs/FIREFOX.md` and `bench/results/pages/firefox-webgpu-kick-20261109.md`. Do not mix those
rows with `pages.jsonl`.

## The two headline numbers after a speed change

Two numbers summarise a run of the `long-article` page, on one machine:

- **time to first visible translated paragraph** (`firstVisibleTextMs`, printed as seconds)
- **full page translated** (`fullPageMs`, printed as seconds)

Both come from a `live` run. Mock numbers describe the scheduler, not the model.

```sh
# one time, on the machine whose numbers you want to record
pnpm install
pnpm build:wllama                          # Docker; pinned wasm, see docs/BUILDING.md
pnpm bench:build:live

# after every speed change
pnpm bench:live --run "after-<short-sha>" --samples 3
pnpm bench:history
```

`pnpm bench:live` prints the table plus a `## Headline numbers (long-article)` section that
states both numbers in seconds, the engine (`CPU only` or `WebGPU`), the thread count, the
commit and whether the tree was dirty. `pnpm bench:history` prints the same section next to the
previous run of the same mode.

Rules that keep a comparison meaningful:

- **Same machine, same mode, same fixture.** A CPU run and a WebGPU run are different claims;
  the summary prints a warning when a comparison spans them.
- **Use the median of `--samples 3`**, not a single run, and do not compare against a run whose
  record says `dirty: true` — that tree was not the commit.
- **One page, one number.** A before/after pair is only meaningful when both values are the
  same metric on `long-article`, with the acceleration stated alongside.
- **Never compare mock with live.** The bench refuses to mix a fake-engine build into a live
  run, and every mock record is labelled `"mode": "mock"`; the summary repeats the warning.

To get a like-for-like pair for a change, run `pnpm bench:live` on the commit before the change
and again after it, and keep both rows.

## What is recorded

One JSON line per page per repetition in `bench/history/pages.jsonl` (`schema: 1`):

| Field                                                                          | Meaning                                                                                                                                                 |
| ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `run`, `at`, `page`, `sample`, `samples`                                       | Which invocation, when, which fixture, and which repetition.                                                                                            |
| `mode`                                                                         | `mock` or `live`. Mock and live numbers must never be compared.                                                                                         |
| `commit`, `dirty`                                                              | Full SHA of the tree the numbers came from, and whether it had uncommitted changes.                                                                     |
| `engine.label` / `backend` / `tier` / `threads` / `chromeTranslator` / `model` | Which engine answered. `chromeTranslator` records whether Chrome's built-in translator existed in that browser; the extension no longer drafts with it. |
| `engine.accelerator` / `engine.accelerateLabel`                                | `cpu`, `webgpu`, `mock` or `unknown`, and an accompanying display label (`CPU only`, `WebGPU`).                                                         |
| `headline`                                                                     | True for the one fixture summarised as the headline numbers (`long-article`).                                                                           |
| `machine`                                                                      | Platform, core count, user agent, cross-origin isolation, viewport.                                                                                     |
| `metrics.firstTextMs`                                                          | Harness command to the first changed block of any kind.                                                                                                 |
| `metrics.firstVisibleTextMs`                                                   | Same, restricted to prose the reader could see without scrolling. **What a reader feels.**                                                              |
| `metrics.viewportDoneMs`                                                       | Every prose block that was on screen when first seen has a finished translation.                                                                        |
| `metrics.fullPageMs`                                                           | Every followed block finished. `null` when the run timed out.                                                                                           |
| `metrics.commitsPerSecond`                                                     | Blocks finished per second between first text and completion. Comparable in both modes.                                                                 |
| `metrics.outputChars`                                                          | Characters that landed in the DOM.                                                                                                                      |
| `metrics.estimatedOutputTokensPerSecond`                                       | `outputChars × 0.447 / s`. Live mode only; an estimate, not a tokenizer call.                                                                           |
| `metrics.reportedRate`                                                         | The rate the page overlay itself printed, verbatim (the `sakutto-perf` hook). In mock mode this is the stub's pacing, not a model.                      |
| `metrics.engineWork`                                                           | `batches` / `pieces` the page asked for, and `engineMs` spent inside the engine. `engineMs` includes the final batch.                                   |
| `metrics.blocks`                                                               | Total tracked blocks, split by prose / heading / UI / code, plus how many were visible/finished.                                                        |
| `metrics.lateBlocks`                                                           | Blocks that entered the DOM after the run started.                                                                                                      |
| `metrics.engines`                                                              | How many blocks carry each `data-sakutto-engine` value.                                                                                                 |
| `metrics.codeUntouched`                                                        | Whether literal `code` blocks kept their exact source text.                                                                                             |
| `metrics.state` / `progress` / `timedOut`                                      | The `data-sakutto-state` the page settled in, the progress label, and whether it stalled.                                                               |

`metrics.blocks.code` is excluded from the finished count: literal code must not be translated.

## Mock vs live, and what mock can actually measure

The fake in-page translator returns the source text immediately, so an unpaced mock run finishes
every page in one tick and no scheduling change can move the clock. Mock mode therefore sets a
synthetic, **deterministic** cost on the fake engine (`ttfbMs: 12`, `msPerChar: 0.35`, three
streaming deltas) proportional to the text length. That makes mock numbers describe:

- sentence splitting and chunking,
- batch packing, concurrency and priority ordering,
- DOM painting and the repaint cadence,
- harness and content-script overhead,

and **not** model speed. A mock run is roughly a tenth as long as a live one. Every mock record is
labelled `mode: "mock"`, carries a note saying so, and the summary repeats the warning.

The pace is a stub, not a simulated model: the fake engine has no queue, no prefill and no shared
concurrency limit, and `pageRates` derives its tok/s from elapsed wall time over a fixed
characters-per-token ratio. So `reportedRate` and `estimatedOutputTokensPerSecond` in a mock record
describe the stub pacing, not a tokenizer or a model. Read the timing rows, `commitsPerSecond` and
`engineWork` there instead; the tok/s numbers only mean something in a live run.

Live mode is the only mode whose tok/s describes the model. Both modes launch with Chrome's built-in
translator disabled at the browser level as well, so every number describes exactly one engine
(PLaMo in live mode, the stub in mock mode) even though the extension itself no longer uses the
built-in translator at all.

## CI

`.github/workflows/ci.yml` runs the mock bench inside the existing `pnpm test:e2e` jobs
(`e2e/bench.spec.ts`). The 1,200-block fixture is a separate test so it can run concurrently
with the other fixtures; both use the same mock pace, reveal mode, and page recorder. The
standalone benchmark commands still run the requested fixtures sequentially. CI downloads no
model and asserts that:

- every fixture loads and the unpacked extension translates it,
- the record matches the `schema: 1` shape,
- a metric is emitted for every page (first text, full page, blocks/s, output chars),
- the page settles in `translated`, every non-code block finished, and nothing times out,
- the late-mount page really does pick up the injected blocks,
- the commit stamped into the record is a real SHA.

Live model runs are not in CI: they need a 573 MB download, WebGPU or several CPU cores, and they
are slow enough to be flaky on shared runners.

## Adding a fixture

1. Write a standalone HTML file in `bench/pages/` with `<html lang="en">`, no external requests.
2. Mark the blocks to follow with `data-bench-id` and `data-bench="prose|heading|ui|code"`. Put the
   attributes on the element the extension translates (a `<p>`, `<li>`, `<h2>`), not on a `<span>`
   inside it; the recorder also resolves an owning block, but a real block keeps the numbers exact.
3. Register it in `scripts/bench/pages.ts` with a one-line `stresses` note.
4. Run `pnpm bench:mock --only <name>` and `pnpm vitest run tests/bench-fixtures.test.ts`.

## History and the checked-in runs

`bench/history/pages.jsonl` holds one **mock** run, `mock-baseline-0340393`, taken on a 4-core
Linux VM with headless Chromium 156 and `--samples 2`. Its commit is `87c341d` and its records
say `"mode": "mock"` and `"dirty": false`. A mock run measures the scheduler, not the model, so
those rows are not a translation speed.

`bench/results/pages/live-windows-09db364-20261107.md` is a **live** run of the same fixtures on
Windows with the real model, commit `a4946bd`, WebGPU, 8 threads, `--samples 3`. Three fixtures
in it timed out and have no full-page number. It is one machine's measurement, not a speed the
extension promises.

WebGPU adapter retry, subgroup fail-safe, and debug-profile timings from the same machine
(2026-11-09, RTX 4070 Ti SUPER, 4 paragraphs + heading, 149 characters) live in
[docs/BUILDING.md](../docs/BUILDING.md#2026-11-09-amdintel-fallback-and-subgroup-fail-safe).
Those are not `pnpm bench:live` rows and are not in `pages.jsonl`.

A live run needs the wasm build from `pnpm build:wllama` and the model in `bench/.cache/`. Run
`pnpm bench:live` on a machine that has both to add another line.

An automatic comparison only considers a run with the **same mode and the same set of fixtures**. A `--only long-article` run is not put next to a
ten-page run, and a live run is not put next to the mock baseline; in both cases the bench says
there is nothing to compare rather than printing a delta. `--baseline` / `--compare` still compare
whatever you name, and the summary prints a warning when that pair spans modes.

## Local server (MLX / LM Studio) on Apple Silicon

The Linux CI environment cannot run MLX. Measure on a Mac, and do **not** claim MLX is faster
without that measurement. Use the same fixtures as a live WebGPU run, then compare
`firstVisibleTextMs` and `fullPageMs` on `long-article`. A live `--local-server-*` run fails
unless `engine:status` reports `backend`/`engineSource` `local-server` and the server
accepts `/v1/completions` with a 2xx. A closed port fails before Chromium starts; a
failed relay (502) is not counted as a completion, and empty metrics are not written to
history. Translations may differ from the built-in engine.

1. Start a Completions server with a PLaMo 3 Translate model. Recipe:
   `mlx_lm.server --model pfnet/plamo-3-translate-0.8b-MLX-4bit` (default
   `http://127.0.0.1:8080/v1`). LM Studio's local server is
   `http://127.0.0.1:1234/v1`. PLaMo's own `serve.py` is often port 8000. See
   [docs/design/mlx-backend.md](../docs/design/mlx-backend.md).
2. Build the live extension: `pnpm bench:build:live`.
3. Built-in WebGPU (baseline):

```sh
pnpm bench:live --run "mac-webgpu" --samples 3 --only long-article
```

4. Local server (same machine, same fixtures). Concurrent completions default to 8
   (`--local-server-parallel`, range 1–16). That default is a starting point for the
   0.8B MLX-4bit weights (~0.98 GB); lower it if a larger model runs out of memory.

```sh
pnpm bench:live --run "mac-mlx" --samples 3 --only long-article \
  --local-server-url http://127.0.0.1:8080/v1 \
  --local-server-model pfnet/plamo-3-translate-0.8b-MLX-4bit \
  --local-server-parallel 8
```

Mac M4, headless Chromium 158, mlx-lm 0.32.2, `pfnet/plamo-3-translate-0.8b-MLX-4bit`,
client f97ab19, `long-article` medians of 3 runs (not product copy):

| Engine                   | firstVisibleTextMs | viewportMs | fullPageMs |
| ------------------------ | -----------------: | ---------: | ---------: |
| Built-in WebGPU          |             0.93 s |     4.08 s |     15.3 s |
| mlx_lm.server parallel 4 |             0.32 s |     5.95 s |     10.1 s |
| mlx_lm.server parallel 8 |             0.53 s |     2.53 s |      8.6 s |

5. Compare the two run labels with `pnpm bench:history --baseline mac-webgpu --compare mac-mlx`.
   The history warns when accelerators differ (`webgpu` vs `local-server`); that warning is
   expected. Quote both numbers with the engine named.

Translation equality (fixed sentence set, same PFML3 prompt as wllama):

```sh
pnpm bench:equality --url http://127.0.0.1:8080/v1 --model pfnet/plamo-3-translate-0.8b-MLX-4bit --out mlx.json
pnpm bench:equality --url http://127.0.0.1:8080/v1 --model pfnet/plamo-3-translate-0.8b-MLX-4bit --compare other.json
```

Dump the built-in engine the same way if you expose it as a completions server, or paste
outputs into the JSON by hand. **Prompt diffs are a client bug. Output diffs across GGUF
Q4_K_M and MLX-4bit are expected** (different 4-bit codecs). Do not treat an output
difference as a speed result.

## Relationship to the older model bench

`pnpm bench` (`scripts/bench/run.ts`) is unchanged in purpose: it probes the raw model and its
scheduler on four synthetic pages. It shares the model download, model route, settings and status
helpers in `scripts/bench/host.ts` with this suite. Use it to answer "what is the engine capable
of"; use `pnpm bench:live` to answer "what does a user wait for on this page".
