# CI 運用手順

English: [CI.md](CI.md)

このリポジトリの GitHub Actions の手順です。拡張機能が配布する中身は変えません。タグのリリースは wllama をソースからコンパイルします。

## SLO

GitHub-hosted の `ubuntu-latest`、キャッシュが生きている前提です。ゲートではなく目標です。

| 指標                                                             | 目標                                                           |
| ---------------------------------------------------------------- | -------------------------------------------------------------- |
| PR のフィードバック p50（キャッシュヒット、wllama 再ビルドなし） | 2 分以内                                                       |
| PR のフィードバック p95（キャッシュヒット）                      | 6 分以内                                                       |
| wllama キャッシュミス時の壁時計                                  | 20 分以内（コンパイルは 1 回）                                 |
| main の成功率和（キャンセル以外）                                | 99% 以上                                                       |
| フレーク                                                         | 既知 0。リトライはインフラの一時失敗だけ                       |
| `v*` Release                                                     | 必ず green。shallow clone とキャッシュだけに頼った wasm は不可 |

```sh
node scripts/ci-stats.ts yuzolabs/yu-sakutto-fork 200
```

この変更一式での実測（`ubuntu-latest`）は [CI.md](CI.md) にあります。数値は `checks` を分割する前のものです。ミスは壁時計 11m 55s（コンパイル 1 回 10m 18s）、ヒットは 2m 07s（`wllama` 9s）。

## ワークフロー

| ワークフロー                                      | きっかけ                                                         | 何のため                                                                    |
| ------------------------------------------------- | ---------------------------------------------------------------- | --------------------------------------------------------------------------- |
| `ci.yml`                                          | PR（draft と `ready_for_review` を含む）、`main` への push、手動 | lint / 型 / 単体 / e2e / ピン留め検査 / 必要ならパッケージ                  |
| `model-pins.yml`                                  | 同じ PR/`main`、毎日 03:17 UTC                                   | 上流 `resolve/main` の GGUF ハッシュ/サイズをカタログの既知リビジョンと照合 |
| `release.yml`                                     | `v*` タグ、手動（`tag` 入力）                                    | タグ検証、wllama をソースからビルド、Chrome zip、GitHub Release 下書き      |
| `pr-labeler.yml` / `community.yml` / `labels.yml` | ラベルと歓迎コメント                                             | 安い。残す                                                                  |

## CI ジョブ

`checks-static` と `checks-unit` は `changes` を待たずに開始します。`e2e` と `caption-quality` は docs だけの PR を skip できるよう `changes` の判定後に開始します。パッケージの実行条件は変わりません。

- `checks-static`: `pnpm lint`、`pnpm format:check`、`pnpm typecheck`、`pnpm api:check` を 1 ジョブ内で並列実行します。常に実行。
- `checks-unit`: `fetch-depth: 0` で `pnpm test` を 2 shard（`1/2`–`2/2`）に分割して常に実行。`bench:pdf:layout` と `bench:equality --check` は shard 1 で実行。
- `e2e`: Playwright の `--shard=i/6` で 6 並列、CI では 3 workers（ローカルは 1）。`fullyParallel: true` なのでファイル単位ではなくテスト単位で分かれます。1,200 ブロックのモックベンチは独立したテストにし、スキーマ・完了・非同期ストリーミングの検証を保ったまま合成 `setTimeout` 待ちだけ短縮しています（`pnpm bench:mock` の既定 `MOCK_PACE` は不変）。`main` への push と `workflow_dispatch` では skip しません。
- `caption-quality`: `pnpm caption:quality --workers=4` で YouTube 字幕品質の 2 つの spec を実行します。docs だけの PR では skip します。
- `checks`: 上記と `changes` を `needs` に持つ集約ジョブ。branch protection 用の名前を固定し、失敗・キャンセルがあれば赤、ブラウザ検査の意図的な skip なら緑。
- `Package chrome` / `Package firefox`: `wllama` の成果物を復元し、wasm の再コンパイルは行いません。Firefox では `web-ext lint` と、展開済みビルドを 2 回目と比較する再現性チェックを行います。

CI の e2e shard では、必須の `caption-quality` ジョブが実行する 2 つの spec を重複実行しません。ローカルとリリースの `pnpm test:e2e` は引き続き全テストを実行します。
WXT の自動ソースアーカイブ生成（`zip: { zipSources: false }`）を止め、2 回目の Firefox ビルドは `pnpm build:firefox` で展開済みディレクトリを比較するため、余計な ZIP 圧縮を省きつつ再現性を検証します。

`main` への push と手動実行ではブラウザ検査を必ず実行します。docs だけの PR でも static と unit は実行します。

## 必須チェック（推奨。リポジトリ設定はこの PR では変えない）

1. CI の `checks`（static / unit / equality / e2e / caption-quality の集約）
2. CI の `pinned-wllama`
3. Model pins の `range`

`Package chrome` / `Package firefox` は必須にしない（通常の PR では skip されるため）。

PR に CI が無く、label と community だけが動いているときは、ほぼ **マージコンフリクト** です。GitHub はコンフリクト中の `pull_request` を実行しません。`pull_request_target` は動きます。draft だからスキップされているのではありません。`main` に rebase して push してください。

## キャッシュ

- wasm のキーは `wllama-v2-<入力の sha256>`（`scripts/wllama-cache-key.ts`）。`patches/optional/` はキーに入れません。
- 古い wasm を `restore-keys` で拾いません。
- 保存は `wllama` ジョブが `verify:wllama` のあと、パッケージの前に行います。
- ヒットしたキャッシュは再検証し、壊れていれば捨ててソースからビルドします。
- キーを捨てるときはプレフィックスを変えます。
- Playwright は `playwright-chromium-${RUNNER_OS}-${ImageOS}-<pnpm-lock sha256>` を各ブラウザジョブ（e2e の 6 shard と `caption-quality`）で共有し、キャッシュヒット時は `PLAYWRIGHT_SKIP_INSTALL=1` で install を省きます。apt のフォントは入れません（`--with-deps` なし）。

### emsdk イメージ

- `.github/actions/build-wllama/action.yml` で使うキーは `emsdk-<tag>-<runner.arch>-<digest>`（現在は `X64` で `4.0.20`）。ダイジェストは `scripts/wllama/pins.ts` で固定しています。
- `from-source` ビルド（タグリリース）ではキャッシュを復元も保存もせず、ダイジェストを指定して取得します。
- wasm のキャッシュミス時にだけ使います。レジストリの一時的な障害に備え、`docker pull` は 3 回まで試行します。

`main` では in-progress をキャンセルしません。PR ブランチだけキャンセルします。`changes` は 1 コミットだけ checkout し、diff の基準コミットだけを depth 1 で fetch します。`packages/*` を変更した PR に新しい `.changeset/*.md` がなければ `changes` は失敗します（`README.md` と `config.json` は対象外）。

## リリース

- 手動実行はタグを `tag` 入力で受け取ります。`RELEASE_TAG` は、手動実行ではその入力、それ以外では push されたタグの名前です。タグを扱うステップはすべてこの値を読みます。`github.ref_name` をタグとして使ってはいけません。手動実行ではブランチ名になるためです。
- 手動で始めるには、Actions で Release を選び、Run workflow を押して、`tag` にタグを入力します。タグはすでに push されている必要があります。

## 遅い・赤いとき

- ジョブ要約（`$GITHUB_STEP_SUMMARY`）の `changes` と `wllama` を見る。
- `checks` が赤なら、失敗した `checks-static` / `checks-unit` / e2e shard を開く。テストのリトライはない。
- `changes` が package 変更で赤なら、正しい semver の新しい `.changeset/*.md` を追加する（`README.md` と `config.json` は対象外）。
- `bench-fixtures` がコミットを見つけられない → `fetch-depth: 0`。
- コンパイルが 2 本並列 → `wllama` ジョブが消えている。回帰。
- モデルピンの 429/5xx → 一時的。チェッカーは 2 回リトライする。403 やサイズ不一致は本物。

## ロールバック

ワークフローとアクションのコミットを `main` で戻します。配布物の中身はこの PR では変わっていません。
