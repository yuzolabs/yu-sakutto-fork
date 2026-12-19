# CI runbook

日本語の手順は [CI.ja.md](CI.ja.md) です。

This is the maintainer runbook for GitHub Actions in this repository. It does not change
what the extension ships. Tag releases still compile wllama from source.

## SLOs

Targets are for GitHub-hosted `ubuntu-latest` and assume the Actions cache is healthy.
They are goals, not gates.

| Signal                                          | Target         | Why                                                                                                    |
| ----------------------------------------------- | -------------- | ------------------------------------------------------------------------------------------------------ |
| PR feedback p50 (warm cache, no wllama rebuild) | ≤ 2 min        | Static, unit, and test-level e2e shards start together, so feedback arrives while the change is fresh. |
| PR feedback p95 (warm cache)                    | ≤ 6 min        | Queueing and the Playwright cache miss should not routinely push past a few minutes.                   |
| PR / main wall clock on a wllama cache miss     | ≤ 20 min       | One emscripten compile, not two. Cache saved even if a later package job fails.                        |
| main green rate (non-cancelled)                 | ≥ 99%          | A red default branch stops every other PR.                                                             |
| Flaky-test rate                                 | 0 known flakes | Failures should be deterministic. Retry only transient infra (image pull, HTTP 429/5xx).               |
| Release `v*`                                    | Must be green  | Shallow-clone bugs and cache-only wasm are not acceptable on a tag.                                    |

`scripts/ci-stats.ts` prints p50/p95 for recent workflow runs:

```sh
node scripts/ci-stats.ts yuzolabs/yu-sakutto-fork 200
```

Measured in upstream jammaru/sakutto before `checks` was split (GitHub-hosted `ubuntu-latest`). The miss is the first PR run after the `wllama-v2-` key; the hit is the next push with the same wasm inputs. The last column is the former serial job; the split static/unit/e2e jobs now replace that wall clock with parallel work.

| Path                                                                    | CI run                                                                     | Wall clock | `wllama` | Package chrome | Package firefox | Legacy `checks` |
| ----------------------------------------------------------------------- | -------------------------------------------------------------------------- | ---------: | -------: | -------------: | --------------: | --------------: |
| miss (before: chrome 12m21s + firefox 17m09s in parallel, wall ~18 min) | [43009192000](https://github.com/jammaru/sakutto/actions/runs/43009192000) |    11m 55s |  10m 18s |            52s |          1m 21s |          1m 59s |
| hit (log: `Cache hit for: wllama-v2-0fa4b43e…`)                         | [43013048966](https://github.com/jammaru/sakutto/actions/runs/43013048966) |     2m 07s |       9s |         1m 18s |          1m 14s |          1m 55s |

## Workflows

| Workflow         | Trigger                                                                                         | Purpose                                                                                                          | Needed on                         |
| ---------------- | ----------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- | --------------------------------- |
| `ci.yml`         | `pull_request` (including drafts and `ready_for_review`), `push` to `main`, `workflow_dispatch` | Lint, format, typecheck, unit tests, e2e, pinned-wllama check, Chrome/Firefox package when the zip inputs change | PRs and main                      |
| `model-pins.yml` | same PR/main events, plus daily `17 3 * * *`                                                    | Range-check upstream `resolve/main` GGUF hash/size against the catalog's known revisions                         | PRs, main, schedule               |
| `release.yml`    | `v*` tags, `workflow_dispatch` with a `tag` input                                               | Recheck the tag, compile wllama from source, zip Chrome, draft GitHub Release                                    | Tags, or a manual run for one tag |
| `pr-labeler.yml` | `pull_request_target`                                                                           | Path labels from `.github/labeler.yml` on the base branch                                                        | PRs                               |
| `community.yml`  | new issues / PRs                                                                                | Welcome comment and `needs-triage` on first issues                                                               | Issues/PRs                        |
| `labels.yml`     | changes to `.github/labels.yml`                                                                 | Sync issue labels; dry-run on PRs                                                                                | Rare                              |

### CI jobs

| Job                                  | Typical duration               | When it runs                                                                                                                                                         |
| ------------------------------------ | ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `changes`                            | ~10 s                          | Always. Classifies the diff (`scripts/ci-changed.ts`). Docs-only diffs set `code=false`.                                                                             |
| `checks-static`                      | ~45 s                          | Always. `lint`, `format:check`, `typecheck`, and `api:check` (public API reports), in parallel with the other checks.                                                |
| `checks-unit`                        | ~2 min                         | Always. Full clone (`fetch-depth: 0`) so `tests/bench-fixtures.test.ts` can see history; runs `pnpm test` and `bench:equality --check`.                              |
| `e2e` (shards `1/4`–`4/4`)           | ~1–1.5 min per shard           | Always, except docs-only pull requests (`code=false`). Four Playwright `--shard=i/4` jobs split individual tests, not files, and share the pnpm and Chromium caches. |
| `caption-quality`                    | ~1 min                         | Always. Deterministic YouTube caption harness (`pnpm caption:quality`) with the same Playwright Chromium cache.                                                      |
| `checks`                             | < 10 s                         | Always after the split jobs. Aggregate pass/fail only; keeps the branch-protection name stable even when e2e is skipped for a docs-only PR.                          |
| `pinned-wllama`                      | ~10–20 s                       | Always. `node scripts/wllama/build.ts --check`.                                                                                                                      |
| `wllama`                             | measured 9s hit / 10m 18s miss | Manual runs, PRs that touch zip/wllama inputs, and code pushes to `main`. One compile. Saves the cache before packaging.                                             |
| `Package chrome` / `Package firefox` | ~1–2 min after wllama          | Same condition as `wllama`. Restore the artifact; do not compile again. Firefox keeps `web-ext lint` and the second zip.                                             |

`checks-static` and `checks-unit` start immediately. The four e2e shards start after `changes` so a docs-only pull request can skip them. Playwright runs with `fullyParallel: true` and three workers in CI (`workers: 1` locally), so shard boundaries divide individual tests instead of whole files; the large video-captions spec no longer lands on a single shard. Four shards keep the slowest shard closer to the median instead of leaving shard 1 around 2 minutes while shard 3 finishes in about 1 minute. Every install job restores the pnpm cache; the e2e shards also share the Playwright Chromium cache. Docs-only pull requests skip e2e, while static and unit still run. Push to `main` and `workflow_dispatch` never skip e2e. The aggregate `checks` job does not rerun tests; it fails if any needed job failed or was cancelled and succeeds if e2e was intentionally skipped. `changes` uses a one-commit checkout and fetches only the base commit it diffs against. Pull requests that change `packages/*` without adding a `.changeset/*.md` fail `changes`; `.changeset/README.md` and `.changeset/config.json` do not count.

## Required checks (recommendation)

Do not change repository rules from this PR. Recommended required checks on `main`:

1. `checks` (CI) — aggregate of static, unit, equality, e2e, and caption-quality
2. `pinned-wllama` (CI)
3. `range` (Model pins)

`Package chrome` / `Package firefox` should **not** be required. They are skipped on ordinary PRs (no zip-input change), and a skipped required check is either pending or a false green depending on the ruleset. They still run on `main` for code changes and on PRs that touch the package path.

Draft PRs should receive the same `pull_request` checks. GitHub does **not** run `pull_request` workflows while the PR has merge conflicts; `pull_request_target` (labels, welcome) still runs. Rebase onto `main` and push. Switching CI to `pull_request_target` would run untrusted PR code against the base branch and is not used.

## Caching

### wllama wasm

- Key: `wllama-v2-<sha256 of build inputs>` from `scripts/wllama-cache-key.ts`.
- Inputs: every file under `scripts/wllama/` except `patches/optional/`, plus `src/engine/wllama/firefox-webgpu-kick.ts`. Optional patches are not applied and must not bust the cache.
- Restore is exact-key only. There is no `restore-keys` fallback: an older wasm would be the wrong bits.
- The cache is saved from the `wllama` job after `pnpm verify:wllama` succeeds, before Chrome/Firefox packaging. A later package failure does not lose the compile.
- A restored cache is verified again. A poisoned entry is deleted and rebuilt.
- Prefix `wllama-v2-` is the bust mechanism. Changing the prefix is enough; do not delete other people's caches by hand.

### emsdk image

- Key: `emsdk-<tag>-<runner.arch>` (currently `4.0.20` on `X64`).
- Used only on a wasm miss. `docker pull` retries three times (transient registry failures).

### pnpm and Playwright

- `actions/setup-node` `cache: pnpm` on install jobs.
- Playwright browsers: `playwright-chromium-${RUNNER_OS}-${ImageOS}-<pnpm-lock sha256>`. `ImageOS` is in the key so an `ubuntu-latest` roll-forward cannot restore a browser built for an older image. Each e2e shard computes the same key and sets `PLAYWRIGHT_SKIP_INSTALL=1`; only a cache miss runs `playwright install chromium`.
- Do not install apt fonts in CI (`playwright install chromium` without `--with-deps`). Do not write tests that depend on CJK font metrics.

### What not to cache

- Do not restore wasm with a prefix fallback.
- Do not cache `vendor/wllama/.checkout/build` into the wasm key. Incremental object files are a future experiment; they are large and can hide a bad compile.

## Concurrency

```yaml
cancel-in-progress: ${{ github.event_name == 'pull_request' }}
```

PR pushes cancel the previous run on that branch. `main` and tags do not cancel. The v1.3.0 release spent 12–17 min compiling because the #63 merge run was cancelled ~7 min in and never saved the cache.

## Release

- `release.yml` Checks uses `fetch-depth: 0` (same reason as CI `checks`).
- `release.yml` Package sets `from-source: true` on `.github/actions/package-extension`. It does not restore a CI wasm cache. `wllama-build.json` still records inputs and output hashes.
- The GitHub Release stays a draft.
- Do not print secrets. Workflows pass them through `env:` and never `run: echo`.
- A manual run takes the tag as its `tag` input. `RELEASE_TAG` is that input on a manual run and the pushed tag's name otherwise. Every step that names the tag reads it. `github.ref_name` must not be read for the tag, because on a manual run it is the branch.

## When CI is slow

1. Open the run and read `$GITHUB_STEP_SUMMARY` on `changes` and `wllama`.
2. `changes` says whether package jobs ran and why (`bundle`, main+code, or skipped).
3. `wllama` says `cache-hit`, `cache-miss`, `from-source`, or `verify-failed`.
4. A miss with no `scripts/wllama` / kick-file / package-action change usually means the key prefix moved or the cache expired (7 days).
5. Two compiles in parallel means the `wllama` job is missing and both package jobs built locally — that is a regression; restore the dedicated job.
6. `node scripts/ci-stats.ts` for p50/p95 against the SLOs.

## When CI is red

| Symptom                                       | What to do                                                                                                                        |
| --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `bench-fixtures` cannot find a commit         | Shallow clone. The job needs `fetch-depth: 0`.                                                                                    |
| No CI on a PR, only labels/welcome            | Almost always a **merge conflict**. GitHub skips `pull_request` workflows until it is rebaseable. Draft vs ready is not the skip. |
| `Package chrome` green, `Package firefox` red | Firefox-only lint or second-zip compare. The wasm cache is already saved.                                                         |
| `range` (model pins) red, HTTP 429/5xx        | Transient Hugging Face. The checker retries twice. Re-run the job if it still failed. HTTP 403/size mismatch is a real pin drift. |
| `checks` red                                  | Open the failed split job (`checks-static`, `checks-unit`, or an `e2e` shard). There is no test retry.                            |
| `changes` red on a package change             | Add a new `.changeset/*.md` with the right semver bump. `.changeset/README.md` and `config.json` do not count.                    |
| Tag `Release` red on unit tests               | Confirm `fetch-depth: 0` is still on that job.                                                                                    |

## Quality that must stay on PRs

These run on every PR (including drafts, once the PR is mergeable):

- `checks-static`: `pnpm lint`, `pnpm format:check`, `pnpm typecheck`, `pnpm api:check`
- `checks-unit`: `pnpm test`, `pnpm bench:equality --check`
- `e2e`: `pnpm test:e2e` in four Playwright shards, unless the PR is docs-only (`code=false`)
- `caption-quality`: `pnpm caption:quality` — deterministic caption regression metrics
- `node scripts/wllama/build.ts --check`
- Chrome zip, worker smoke test, Firefox `web-ext lint`, and second-build compare **when zip inputs change**; on `main`, also when any non-docs code changes

Docs-only pull requests still run static and unit checks; they only skip the browser e2e shards. Push to `main` and manual runs never skip e2e. Assertions are not weakened. Live model benches stay out of CI.

## Rollback

Revert the workflow/action commits on `main`. The previous cache prefix `wllama-<hash>` may still be warm for a few days; `wllama-v2-` will miss once after a revert if that revert restores the old key. Shipping artifacts are unchanged: this PR only changes how CI builds and caches them.
