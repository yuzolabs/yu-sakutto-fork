# Upstream 同期ガイド

## 目的

upstream（`jammaru/sakutto`）の変更をこのフォーク（`yuzolabs/yu-sakutto-fork`）へ取り込むたびに確認するチェックリストです。upstream 自身の運用に属するもの（Web サイト、アナリティクス、コミュニティ、スポンサー募集、ストア公開、アカウント固有の ID など）がこのリポジトリへ再追加されないようにし、マージで混入した場合は必ず削除します。

## 取り込み手順

- **リモート構成**:
  - `origin`: `https://github.com/yuzolabs/yu-sakutto-fork`
  - `upstream`: `https://github.com/jammaru/sakutto`（push 無効化）
  - upstream のリリースは `vX.Y.Z` タグで管理されています。
- **マージ方法と理由**:
  - `yuzolabs/yu-sakutto-fork` の GitHub 設定はスカッシュマージのみ許可されています（マージコミット・リベースマージは無効）。PR を `main` へ取り込む際も必ずスカッシュマージを使用します。
  - このフォークは upstream（`v1.9.1`）のコードをコピーして開始されたため、`main` は upstream と共通のコミットを持たず、同期 PR をスカッシュマージする運用でも upstream のコミット履歴は `main` に入りません。そのため、`main` から切ったブランチでそのまま `git merge <upstream タグ>` や `git merge -s ours <コミット>` を実行すると `fatal: refusing to merge unrelated histories` で停止します。
  - 先に前回の同期地点を `git merge -s ours --no-ff --allow-unrelated-histories <前回のタグかコミット>` で記録すると、ファイル内容を一切変えずにそのコミットをマージベースにできるため、続く `git merge <新しいタグ>` では前回の同期以降に双方が変更した箇所だけがコンフリクトします。
  - **履歴の例**: PR #14 は upstream のコミット `8893525` までを取り込んだため、`v1.11.0` の同期では最初に `8893525` をこの方法で記録してから `v1.11.0` をマージしました。`v1.12.0` の同期では最初に `v1.11.0` を記録してから `v1.12.0` をマージしました。その次の同期では `v1.12.0` の記録から始めます。
- **手順**:
  1. upstream のタグを取得します。

     ```sh
     git fetch upstream --tags
     ```

  2. `origin/main` から作業ブランチを作成します（例: `feat/merge-upstream-vX.Y.Z`）。
  3. 前回の同期で完全に取り込んだ upstream のタグまたはコミットを確認します（`main` 上の前回同期のスカッシュコミットタイトルに記載されています）。

     ```sh
     git log origin/main --format='%h %s' --grep='jammaru/sakutto'
     ```

  4. ファイルを変更せずに前回の同期地点を記録し、差分がないこととマージベースが設定されたことを確認します。

     ```sh
     git merge -s ours --no-ff --allow-unrelated-histories -m "chore: record jammaru/sakutto <前回のタグ> as already merged into the fork" <前回のタグかコミット>
     git diff --quiet HEAD^1 HEAD && echo ok
     git merge-base HEAD <前回のタグかコミット>
     ```

     - `--allow-unrelated-histories` はこの手順でのみ使用し、次の本マージでは絶対に使わないでください（本マージで使うと共通の基点がないまま比較されるため、双方で内容が異なるファイルがすべて add/add コンフリクトになります）。
     - 記録してよいのは、`main` に変更内容がすべて含まれている upstream コミットのみです。それより新しいコミットは記録しないでください。

  5. 通常のマージ（`--allow-unrelated-histories` なし）で新しいタグを取り込みます。

     ```sh
     git merge <新しいタグ>
     ```

  6. 下記の各セクションに従ってコンフリクトを解消し、一覧にある不要項目が復活していれば専用のコミットで削除したうえで、「取り込み後の確認」を実行します。
  7. PR タイトルに取り込んだ upstream のタグまたはコミットを明記して PR を作成し（例: `Merge jammaru/sakutto vX.Y.Z into the fork`）、スカッシュマージします。`main` 上のスカッシュコミットタイトルは次の同期の手順 3 で参照されるため、正確なタグまたはコミット名を必ず含めてください。

## 追加しない・取り込んだら削除するもの

**一般原則**: upstream の運用に属するもの（ドメイン・Web サイト、アナリティクス・トラッキング、コミュニティサーバー、資金支援・スポンサー、ストア掲載・ストア公開ツール、アカウント固有の ID）は追加しません。同種の新規項目が見つかった場合は削除し、このリストに追記してください。

1. **upstream の公式 Web サイト**
   - **内容・upstream での場所**: `site/` ディレクトリ（upstream のドメイン `sakutto.jammaru.com` 向け Astro サイト。`site/cloudflare.config.ts` で Cloudflare へデプロイ、`site/src/layouts/SakuttoLayout.astro` で upstream の Google Analytics タグ `G-MXWPCHXW89` を読み込み、upstream の Discord へリンクし、`site/content/PRIVACY.md` で問い合わせ先を `jammaru/sakutto` にしている）、同サイトのみをビルドする `.github/workflows/site.yml`、`.github/dependabot.yml` の `/site` 設定、`scripts/ci-changed.ts` と `.github/workflows/ci.yml` の `site-only` 判定、および `.prettierignore` と `eslint.config.mjs` 内の `site/**` 指定。
   - **フォーク側の方針**: Web サイトを持ちません。
2. **upstream のアナリティクス・トラッキング ID**
   - **内容・upstream での場所**: Google Analytics / `gtag.js` / `googletagmanager.com` などのトラッキングコードや ID 全般。
   - **フォーク側の方針**: 拡張機能のプライバシーポリシーでアナリティクスを使用しないことを明記しているため、一切入れません。
3. **upstream の Discord（`https://discord.gg/pdSRBaSr38`）**
   - **内容・upstream での場所**: `README.md` / `README.ja.md` のバッジとリンク、`CONTRIBUTING.md` / `CONTRIBUTING.ja.md`、`.github/ISSUE_TEMPLATE/config.yml` の問い合わせリンク、`.github/workflows/community.yml` の初回 Issue 歓迎コメント、および Code of Conduct の適用範囲における Discord の記載。
   - **フォーク側の方針**: 質問の案内先は Question Issue フォーム（`.github/ISSUE_TEMPLATE/question.yml`）とします（PR #8 で変更）。
4. **upstream のスポンサー・支援案内**
   - **内容・upstream での場所**: `.github/FUNDING.yml`、`README.md` / `README.ja.md` の「Support」「Sponsors」セクションおよび目次エントリ、`https://github.com/sponsors/jammaru`、スポンサーのアバター画像。
   - **フォーク側の方針**: スポンサー募集を行いません（PR #8）。
5. **ストア公開関連（PR #3 で削除済み）**
   - **内容・upstream での場所**:
     - ワークフロー: `.github/workflows/amo.yml`、`.github/workflows/chrome-web-store.yml`、`.github/workflows/release.yml` 内の Chrome Web Store ジョブ、`.github/actions/package-extension/action.yml` 内の AMO ソース zip 手順
     - スクリプト・設定: `scripts/amo-metadata.ts`、`scripts/amo-source-package.ts`、`scripts/chrome-web-store.ts`、`scripts/cws-upload.ts`、`package.json` の `source:firefox` スクリプト、`amo-metadata.json`、`SOURCE_CODE_REVIEW.md`
     - ドキュメント: `docs/AMO_LISTING.md`、`docs/AMO_REVIEW_NOTES.md`、`docs/AMO_UPLOAD.md`、`docs/CWS_LISTING.md`、`docs/CWS_REVIEW_NOTES.md`、`docs/CWS_UPLOAD.md`、`docs/CWS_UPLOAD.en.md`
     - テスト: `tests/amo-listing.test.ts`、`tests/amo-metadata.test.ts`、`tests/amo-source.test.ts`、`tests/amo-workflow.test.ts`、`tests/chrome-web-store.test.ts`、`tests/cws-upload.test.ts`
     - README のストアバッジ（Chrome Web Store のバージョン・ユーザー数・評価、Firefox Add-ons）およびこのフォークがストアで公開されているとする記述全般
   - **フォーク側の方針**: Chrome Web Store や Firefox Add-ons には公開しません。**例外として残すもの**: README の Install セクションおよび `docs/FIREFOX.md` において「元の Sakutto（the original Sakutto）」として upstream のストアページを紹介するリンクは残します。
6. **拡張機能内の upstream 固有 ID・リンク（PR #8）**
   - **内容・upstream での場所**: Firefox アドオン ID（upstream は自らの AMO 掲載に紐づく `sakutto@jammaru` を使用）、およびアプリ内プライバシーリンク（upstream は `https://jammaru.com/sakutto/privacy/` を使用）。
   - **フォーク側の方針**: `src/shared/browser.ts` の `FIREFOX_EXTENSION_ID` は `sakutto@yuzolabs` を維持し、`src/shared/plamo-license.ts` の `PROJECT_LINKS.privacy` はこのリポジトリの `PRIVACY.md`（`https://github.com/yuzolabs/yu-sakutto-fork/blob/main/PRIVACY.md`）を維持します。
   - **保護しているテスト**: `tests/browser.test.ts`、`tests/locales.test.ts`（`"links the privacy policy and the source from both pages"`）、`tests/package-audit.test.ts`、`e2e/extension.spec.ts`、およびリリース・CI ワークフローに `chrome-web-store` が含まれないことを検証する `tests/release.test.ts`。
7. **リポジトリ URL の使い分け**
   - **内容・upstream での場所**: issue、セキュリティアドバイザリ、リリース、リポジトリ内ファイルへのリンク。
   - **フォーク側の方針**: このプロジェクト自身の issue・セキュリティアドバイザリ・リリース・ファイルへのリンクには `https://github.com/yuzolabs/yu-sakutto-fork/...` を使用します。一方、特定の upstream issue、PR、Actions 実行、コミットへのリンクはフォーク側には存在しないため、`https://github.com/jammaru/sakutto/...` のまま残します（例: `docs/design/mlx-backend.md` の upstream issue #59 / #56 / #284、`docs/CI.md` の CI 実行表）。`jammaru/sakutto` の URL を一括置換しないでください。
   - **補足**: arXiv PDF ベンチマーク（`scripts/bench/arxiv/cache.ts`）が送る User-Agent は、このプロジェクトを名乗るものなので `https://github.com/yuzolabs/yu-sakutto-fork` を使用します（upstream は `https://github.com/jammaru/sakutto` を使用しており、`v1.12.0` の取り込み後に変更しました）。一方、`scripts/bench/arxiv/version.ts` はローカルにないリリースタグを `upstream` リモートから取得し、その URL が `https://github.com/jammaru/sakutto` であることを確認します。これは上記「リモート構成」と一致するため、変更しません。
8. **upstream の npm ライブラリ公開関連**
   - **内容・upstream での場所**: `.github/workflows/publish-libraries.yml`、および `docs/RELEASING.md` / `docs/RELEASING.en.md` / `docs/CI.md` / `docs/CI.ja.md` 内の npm 公開手順（`@sakutto/*` の `libs-v*` タグ公開、OIDC trusted publishing など）。
   - **フォーク側の方針**: このフォークでは npm パッケージを公開しないため、公開ワークフローと公開手順を除外します。
9. **upstream 開発者宛の連絡リンク**
   - **内容・upstream での場所**: 設定画面やドキュメント内の upstream 開発者個人への連絡リンク（例: `e2e/options-developer-contact.spec.ts` で検証される連絡先リンクなど）。
   - **フォーク側の方針**: 問い合わせ先はフォーク側の Issue フォームに統一するため、upstream 開発者宛の連絡リンクは除外します。

## 削除してはいけないもの

過剰な削除を防ぐため、以下は必ず残します。

- MIT ライセンスおよび著作権表示 `Copyright 2026 jammaru`（`LICENSE`、README の Licenses セクション、`THIRD_PARTY_NOTICES.md`）
- `NOTICE` および `THIRD_PARTY_NOTICES.md`
- `package.json` の `author`
- README の Contributors セクション
- `README.md` 冒頭の「`jammaru/sakutto` をベースにしている」旨の注記、および元のプロジェクトとして `jammaru/sakutto` を指すリンク
- `CHANGELOG.md` 内の過去の upstream リリース履歴

## 衝突したときにフォーク側を残すもの

- `package.json` の `version`: フォーク側のバージョンを維持します。
- `CHANGELOG.md`: フォーク側のリリースセクションを先頭に置き、その下に upstream のリリースセクションを続けます。
- フォーク独自の機能: 維持したうえで upstream の新しいコードへ引き継ぎます（例: X ポスト翻訳に関する `public/_locales/*/messages.json` のメッセージや `src/entrypoints/popup/App.svelte` のコントロール）。
- README の Install セクション: このフォークはどのストアにも公開していないこと、およびソースからのビルド手順を維持します。
- wllama パッチの番号: `scripts/wllama/patches/` にはフォーク独自のパッチ（`0017-get-result-safe-utf8.patch`、`0018-failed-action-error-response.patch`）があります。パッチはファイル名順に適用されます。upstream がフォークで使用済みの番号のパッチを追加した場合は、フォーク側のファイル名を維持し、upstream のパッチを空いている次の番号へ改名します（例: `v1.12.0` の `0017-plamo-tokenizer-table-build.patch` は `0019-plamo-tokenizer-table-build.patch` にしました）。あわせて `tests/wllama-build.test.ts` と `docs/BUILDING.md` にあるパッチのファイル名・番号の参照を更新し、`pnpm wllama:check` ですべてのパッチが適用できることを確認します。

## 取り込み後の確認

マージおよび不要項目の削除後、次のコマンドを実行して確認します。

```sh
git grep -n -I -E 'discord\.gg|sponsors/jammaru|googletagmanager|gtag/js|jammaru\.com|sakutto@jammaru|chrome-web-store|cws-upload|amo-metadata|amo-source-package' -- . ':!CHANGELOG.md' ':!pnpm-lock.yaml' ':!docs/UPSTREAM_SYNC.md'
for p in site .github/FUNDING.yml .github/workflows/site.yml .github/workflows/amo.yml .github/workflows/chrome-web-store.yml SOURCE_CODE_REVIEW.md amo-metadata.json; do [ -e "$p" ] && echo "remove: $p"; done
git grep -n -E 'github\.com/yuzolabs/yu-sakutto-fork/(issues|pull|actions/runs)/[0-9]+'
```

現在のツリーでは、1 つ目のコマンド（このガイド自体は該当文字列を列挙しているため除外）は次の期待される 3 行のみを出力します（これらは問題なく、そのまま残します）。

- `tests/network-surface.test.ts` の 1 行（`https://jammaru.com/sakutto` を用いた `remoteReferences` のユニットテスト入力）
- `tests/release.test.ts` の 2 行（リリースおよび CI ワークフローに `chrome-web-store` が含まれないことのアサーション）

2 つ目のコマンドは何も出力しないことを確認します。3 つ目のコマンドでは、出力されたすべての番号がこのフォークに実在する issue / PR / 実行であることを確認し、upstream にしか存在しないものは `jammaru/sakutto` を指すように修正します。

クリーンアップが完了したら、続けて以下を実行します。

```sh
pnpm lint
pnpm format:check
pnpm typecheck
pnpm test
```
