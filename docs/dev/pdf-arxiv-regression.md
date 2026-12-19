# arXiv PDF 回帰検査の運用手順

開発中の Sakutto で PDF を検査し、ダッシュボードで見つけた候補をブラウザで確かめ、修正した症状を同じページで再検査する。以下のコマンドは Windows・macOS ともにリポジトリのルートで実行する。

検査ツールは Node.js 上の TypeScript で実装する。今後、シェル固有の処理が必要になった場合は、実装前に開発者へ相談する。

## 誰が何をするか

```mermaid
sequenceDiagram
    participant T as Node.js 検査ツール
    participant A as コーディングエージェント
    participant D as 開発者
    T->>T: 固定ルールとスタブ翻訳で検査し、JSON から HTML を生成
    T-->>D: HTML ダッシュボード
    T-->>A: 同じ HTML ダッシュボード
    D->>D: 開発中の拡張で対象ページを翻訳し、画面を確認
    A->>D: 再現ページと根拠を添えて Issue のまとめ方を提案
    D-->>A: 起票単位と修正完了の条件に合意
    A->>A: GitHub Issue を登録、または既存の Issue に追記
    opt 修正できる場合
        A->>T: 修正後、同じ PDF の同じページを再検査
        A->>D: Issue に記録した修正前後の結果を提示
        D->>D: 実際の表示と完了条件を照合
    end
```

## 1. 検査するブランチで拡張を準備する

Node.js は `.nvmrc`、pnpm は `package.json` の `packageManager` に指定された版を使う。通常版の Chrome 拡張をビルドする。初回に `vendor/wllama/dist/` がない場合は、先に同じブランチの手順で翻訳用 WASM を用意する。自動レイアウト検査だけを行う場合は、依存パッケージのインストール後、次の節から実行できる。[wllama のビルド手順](../BUILDING.md)

```sh
pnpm install --frozen-lockfile
pnpm build
```

Chrome で `chrome://extensions` を開き、デベロッパー モードを有効にする。「パッケージ化されていない拡張機能を読み込む」で **`.output/chrome-mv3`** を選ぶ。すでに登録済みなら、ビルド後に拡張を再読み込みする。実翻訳に使うモデルは拡張の初回設定で準備する。

## 2. 同じ作業ツリーで PDF を検査する

初回は固定リストにある版の PDF を取得する。1,069 本すべてを初めて取得すると、1 リクエスト 1 秒以上の間隔を空けるため、約 18 分以上かかる。PDF と SHA-256 は `bench/.cache/arxiv/` に保存される。[対象論文リスト](../../bench/pdf/arxiv/corpus.json)

```sh
pnpm bench:pdf:arxiv --fetch-only
pnpm bench:pdf:arxiv --offline
```

2 回目以降は `--offline` の行だけでよい。既定の検査範囲は各論文の先頭 12 ページまで。完了後、**拡張を読み込んだ Chrome** で `bench/results/arxiv/index.html` を開く。候補の検出と HTML の生成には AI を使わない。

## 3. ダッシュボードの数字を読む

最初に「検査したコード」のブランチ・コミット・未コミット変更の有無を見て、読み込んだ拡張の作業ツリーと照合する。

| 表示                     | 読み方                                                                                                                                            |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| 読み込んだ論文 PDF       | 今回読み込めた論文の本数。検査失敗は「検査条件」で確認する。                                                                                      |
| 不具合らしい現象（延べ） | 検出ルールに該当した観測の合計。重なり 5 ペアなら 5 件。同じ場所に複数の指標が反応した場合もそれぞれ数える。                                      |
| 症状別の内訳             | ペア・行・ブロック・ページなど、症状ごとの単位を見る。検査ルール v2 では、原文行の左右いずれかが覆いから 0.5 pt を超えて出たときに 1 行と数える。 |
| 該当ページを見る         | 同じ PDF の同じページを 1 行にまとめる。絞り込みで候補を選び、「検出の根拠」で詳細を開く。                                                        |

たとえば、1 本の PDF の 9 ページ目に重なりが 5 ペアあれば、延べ 5 件、一覧は 1 行、ページリンクは一つになる。この 5 件をいくつの Issue で扱うかは、再現箇所を確認してから決める。

### 開発中の拡張で手動再現する

1. 一覧の「PDF の ○ ページ目を開く」から原文を開く。ページ番号は PDF の先頭を 1 とする。
2. Sakutto の「この PDF を翻訳」を選び、翻訳リーダーでも同じページへ移動する。候補が指す図・ラベル・段落の周辺を原文と見比べる。
3. 目視で判断しにくければ、**翻訳したページ全体のスクリーンショット**と**ダッシュボードの該当行**（論文 ID、ページ番号、症状別の内訳、「検出の根拠」）をコーディングエージェントのチャットに貼る。

> ダッシュボードの各指摘がこの画像のどこに対応するか、赤い印と番号で示してください。各番号について、何が問題なのか、画像でもその症状が確認できるかを説明してください。

例として、`2609.18109v2` の 3 ページ目では「ラベル・表セル 2 ブロック、重なり 1 ペア、段またぎ 1 回」と出た。開発者の翻訳画面で検出内容と一致したのは、図の下に英語のまま残った「Unloaded Configuration」だった。こうした場合は、画面で確認できた症状と、自動検査だけで出た候補を個別に記録する。[例に使った PDF の 3 ページ目](https://arxiv.org/pdf/2609.18109v2#page=3)

## 4. 再現例を整理して GitHub Issue に登録する

エージェントは開発者と同じダッシュボードを参照し、どの検出を 1 件の Issue にまとめるかを、代表ページと理由を添えて提案する。同じページに出た複数の警告は、対象箇所・失敗条件・期待する修正結果を照合する。開発者と単位・優先度・完了条件に合意したら、新規 Issue に登録するか、既存の Issue に再現例を追記する。

| Issue に残す項目 | 記入内容                                                                                                                           |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| 症状と確認方法   | 読者にどう見えるか。自動検査のみ／ブラウザの実翻訳で確認、のどちらかを明記する。ヘッドレスのスタブ描画を使った場合はその旨を書く。 |
| 再現条件         | Sakutto のタグまたはブランチ・コミット、未コミット変更の有無、検査ルールの版、論文の版付き ID、PDF の SHA-256、ページリンク。      |
| 根拠と起票単位   | 図や段落の目印、検出値と単位、必要に応じて注記した画像、同じ Issue に含める再現例とその理由。                                      |
| 修正完了の条件   | 同じ入力で、どの箇所がどう表示されれば完了とするか。                                                                               |

## 5. 修正後に同じページを再検査する

修正できる場合は、修正前後の結果を別の出力先に保存する。次は上の論文の 3 ページ目を検査する例。ほかの PDF に適用するときは ID・ページ番号・SHA-256 を Issue の値に置き換える。ハッシュは全件検査の `result.json` 内の対象論文の `hash` で確認できる。

**修正前**

```sh
pnpm bench:pdf:arxiv --offline --ids 2609.18109v2 --page 3 --expect-pdf-sha256 f1d463f162fb0d12943e8510f0ebc6aa729f3a887f83efa74f11ea46f8aacd15 --out-dir bench/results/arxiv/before-fix
```

**修正後**

```sh
pnpm bench:pdf:arxiv --offline --ids 2609.18109v2 --page 3 --expect-pdf-sha256 f1d463f162fb0d12943e8510f0ebc6aa729f3a887f83efa74f11ea46f8aacd15 --baseline bench/results/arxiv/before-fix/result.json --out-dir bench/results/arxiv/after-fix
```

開発者は `pnpm build` 後に Chrome で拡張を再読み込みし、同じページをもう一度翻訳する。エージェントが修正前後のコミット、対象箇所の検査結果と画面での結果を Issue に追記する。開発者が登録時の完了条件と照合し、症状が解消したら完了とする。

## 6. 拡張ビルドなしで修正前後の画像（Before / After）を比較する

PDF レイアウトの不具合を修正している最中に、**Chrome 拡張をビルドせずに** 修正前（赤枠）と修正後（緑枠）の比較用 PNG 画像、および並列比較ページ（`diff.html`）を自動生成できる。コーディングエージェントが修正の妥当性を視覚確認したり、PR 用の証拠画像を揃えたりするときに使う。

### A. 特定ページの Before / After 比較（スタブ翻訳・数秒）

修正前の基準ツリー（例：`upstream/main` の worktree）を `--before-dir` に渡し、`--export-png` を付ける。複数の再現ページを一度に並べる場合は `--ids ID:PAGE,...` 形式を使う（別ディレクトリ同士を比較したい場合は `--after-dir` も指定できる）。なお、`--before-dir` に指定する基準 worktree でも事前に `pnpm install` が必要。

```sh
pnpm bench:pdf:arxiv --offline \
  --ids 2611.31560v1:6,2609.38653v1:9 \
  --export-png \
  --before-dir bench/.cache/baseline-main \
  --out-dir bench/results/arxiv/my-fix-diff
```

生成される成果物：

- `index.html`: 通常のダッシュボード（上部に `Before / After 比較` へのリンクと PNG 一覧を表示）
- `diff.html`: 差分が出たページだけを **左に Before（赤枠）・右に After（緑枠）** で並べた並列比較ページ
- `pdfs/*-before.png` / `pdfs/*-after.png`: 変化したブロックだけに枠を描画した 2x 解像度 PNG（変化のないブロックには枠を描かない）。`--export-png` のみ指定した場合は PDF ファイルは保存しない（翻訳済み PDF ファイルも必要な場合のみ `--export-pdf` を併用する）

### B. 実モデル（PLaMo 0.8B / ローカル LLM サーバー）での Before / After 比較

OpenAI 互換の `/v1/completions`（PFML3 プロンプト対応）サーバーを用意すれば、`--translator local-server` を足すだけで実翻訳の Before / After 画像を生成できる。

**ローカル LLM サーバーの準備方法（いずれか）**

1. **LM Studio を使う場合**:
   - モデル検索で `pfnet/plamo-3-translate-0.8b-GGUF`（推奨量子化：`plamo-3-translate-0.8b-Q4_K_M.gguf`、高精度版なら `pfnet/plamo-3-translate-2b-GGUF`）をダウンロードしてロードする。
   - **Developer → Local Server** を起動する（既定 URL：`http://127.0.0.1:1234/v1`。別マシンの LAN アドレスを使う場合は実行時に `--allow-remote` を付ける）。
2. **`llama-server`（llama.cpp）を使う場合**:
   - 入手済みの GGUF ファイルを指定して起動する（例：`llama-server -m plamo-3-translate-0.8b-Q4_K_M.gguf --port 8080`、URL：`http://127.0.0.1:8080/v1`）。
3. **接続とモデル ID の確認**:
   - `GET http://<host>:<port>/v1/models` の応答に含まれる `data[].id`（例：`plamo-3-translate-0.8b`）を `--server-model` に指定する。
   - コーディングエージェントは、ローカル LLM サーバーが未起動・未導入の場合に無断でソフトをインストールせず、まずユーザーに利用可能なサーバー URL の有無を確認するか、手順 A（スタブ翻訳）でレイアウト差分を確認する。

```sh
pnpm bench:pdf:arxiv --offline \
  --ids 2611.31560v1:6,2609.38653v1:9 \
  --translator local-server \
  --server-url http://127.0.0.1:1234/v1 \
  --server-model plamo-3-translate-0.8b \
  --server-parallel 4 \
  --export-png \
  --before-dir bench/.cache/baseline-main \
  --out-dir bench/results/arxiv/my-fix-real-diff
```

- 訳文は既定で `bench/.cache/arxiv-translations.jsonl` に追記保存される（`--translation-cache` で変更可）。2 回目以降は差分ブロックのみ推論するため、数秒で再生成できる。
- `result.json` の `rules.stub` に `local-server:<model>` が記録されるため、`compareRuns` でスタブ結果と実モデル結果が誤って比較されることはない。

### C. 1,069 本全論文回帰で変化ページだけ Before / After 画像を切り出す

全件回帰で影響が出たページだけをまとめて視覚レビューしたい場合は、`--baseline` と `--export-changed-only` を組み合わせる。ベースラインから指標が変化したページだけを対象に前後 PNG と `diff.html` が出力される。

```sh
pnpm bench:pdf:arxiv --offline \
  --baseline bench/results/arxiv/baseline-main/result.json \
  --before-dir bench/.cache/baseline-main \
  --export-png --export-changed-only \
  --out-dir bench/results/arxiv/my-fix-full
```

### コーディングエージェント向けの確認ポイント

1. 修正前後の比較では、`pdfs/*-before.png`（赤枠）と `pdfs/*-after.png`（緑枠）を実際に画像として開き、狙った不具合が解消しているか・隣接ブロックに意図しない崩れが出ていないかを目視確認する。
2. PR の証拠として貼る画像は、可能な限り `--translator local-server`（実モデル）で生成した `*-before.png` / `*-after.png` または `diff.html` の結果を使う。
3. 実フォントの 1px 単位のクリップや拡張 UI（オーバーレイ・マーカー）の最終確認が必要な場合は、代表ページだけ実ブラウザ（`--browser-repro` または開発ビルド）で確認する。

## 検査結果の保存先と比較条件

- `index.html` は今回の検査画面、`result.json` は検査条件とページ単位の結果、`comparison.json` は比較条件・差分・比較対象外の理由を収める。途中終了時は `*.partial.ndjson` に処理済みの論文が残る。
- 対象は `--ids`、`--categories`、`--limit`、`--max-pages` で絞れる。1 本の特定ページには `--ids` と `--page` を使う。コンソールに出力されたダッシュボードのパスを開く。出力先は `--out-dir`、PDF の保存先は `--cache-dir` で指定できる。
- 比較には、同じ検査ルールで取得した、同一 SHA-256 の PDF の共通ページを使う。既定の比較元は同じ出力先の `last-success.json`。`--write-baseline` で名前を付けて保存し、`--baseline` で参照できる。検査ルールが変わった場合、通常実行では今回の成功結果が次回の比較元になる。
- 終了コードは成功が `0`、検査失敗や明示的な比較が不能な場合が `1`、`--fail-on-regression` で悪化を検出した場合が `2`。悪化時も検査結果と差分は保存される。

## リリース版で同じページを再検査する

```sh
pnpm bench:pdf:arxiv --offline --sakutto-version v1.10.0 --ids 2611.23990v1 --page 8
pnpm bench:pdf:arxiv --sakutto-version v1.10.0 --ids 2611.23990v1 --page 8 --build-extension
pnpm exec playwright install chromium
pnpm bench:pdf:arxiv --offline --sakutto-version v1.10.0 --ids 2611.23990v1 --page 8 --browser-repro
```

`--sakutto-version` は `refs/tags/v1.10.0` のような Git リリースタグを使う。
`1.10.0` と入力した場合も `v1.10.0` を解決する。`package.json` に同じバージョンを書く
開発コミットは、ダッシュボードでリリースタグと区別して表示される。

正式リリースを比較元にして、現在の作業ツリーを全件検査する例。

```sh
pnpm bench:pdf:arxiv --offline --sakutto-version v1.10.1 --out-dir bench/results/arxiv/release-v1.10.1
pnpm bench:pdf:arxiv --offline --baseline bench/results/arxiv/release-v1.10.1/result.json
```

指定タグのワークツリーは `bench/.cache/arxiv/repro/` に作成される。
指定タグの Node・pnpm を実行環境に用意する。Windows で `pnpm` の実行元を特定できない場合は
`SAKUTTO_ARXIV_PNPM` に `pnpm.mjs` または `pnpm.exe` の絶対パスを指定する。
`--offline` で指定タグを検査するには、Git タグと pnpm の依存キャッシュも必要になる。

通常のレイアウト検査と `--browser-repro` はスタブ翻訳を使う。
`--browser-repro` は拡張を一時 Chromium プロファイルに読み込み、対象ページのスクリーンショットを保存する。
`--build-extension` は標準の Chrome 拡張を生成し、出力先を表示する。
標準ビルドでは対象タグと一致する wllama 成果物が必要。
既存成果物があれば `SAKUTTO_ARXIV_WLLAMA_CACHE` に検証済みの `vendor/wllama/dist/` を指定できる。
利用できる成果物がなければ対象タグの手順で Docker を使ってビルドする。
標準ビルドの実機確認後は `--cleanup-repro` に出力された worktree 名を渡して後片付けできる。

```sh
pnpm bench:pdf:arxiv --serve
```

コマンドに表示されたローカル URL を開くと、不具合詳細の「再検査」からタグと実行モードを選べる。
`--out-dir` を指定して検査した場合は、`--serve` にも同じ出力先を指定する。
他のリリースタグを選択肢に出すには、upstream のタグをローカルに取得してサーバーを再起動する。
