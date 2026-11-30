# Upstream 同期ガイド

## 目的

upstream（`jammaru/sakutto`）の変更をこのフォーク（`yuzolabs/yu-sakutto-fork`）へ取り込むたびに確認するチェックリストです。upstream 自身の運用に属するもの（Web サイト、アナリティクス、コミュニティ、スポンサー募集、ストア公開、アカウント固有の ID など）がこのリポジトリへ再追加されないようにし、マージで混入した場合は必ず削除します。

## 取り込み手順

- **リモート構成**:
  - `origin`: `https://github.com/yuzolabs/yu-sakutto-fork`
  - `upstream`: `https://github.com/jammaru/sakutto`（push 無効化）
  - upstream のリリースは `vX.Y.Z` タグで管理されています。
- **マージ方法**:
  - upstream のタグまたはコミットを**通常のマージコミット**で取り込みます。
  - その PR を `main` へ取り込む際も、スカッシュではなく**マージコミット（merge commit）**を使用します。
  - **理由**: PR #14 で upstream をスカッシュマージした結果、`main` には変更内容だけがあり upstream のコミット履歴が含まれず、Git が共通祖先を見つけられなくなりました。そのため、次のマージで適切なマージベースを確保するために `-s ours`（ファイル変更なし）の別マージで upstream コミット `8893525` をマージ済みとして記録する必要がありました。
- **取り込み後の対応**:
  - マージ後は下記の「取り込み後の確認」を実行し、復活した項目があれば専用のコミットで削除します（削除理由をコミットメッセージに明記してください）。

## 追加しない・取り込んだら削除するもの

**一般原則**: upstream の運用に属するもの（ドメイン・Web サイト、アナリティクス・トラッキング、コミュニティサーバー、資金支援・スポンサー、ストア掲載・ストア公開ツール、アカウント固有の ID）は追加しません。同種の新規項目が見つかった場合は削除し、このリストに追記してください。

1. **upstream の公式 Web サイト**
   - **内容・upstream での場所**: `site/` ディレクトリ（upstream のドメイン `sakutto.jammaru.com` 向け Astro サイト。`site/cloudflare.config.ts` で Cloudflare へデプロイ、`site/src/layouts/SakuttoLayout.astro` で upstream の Google Analytics タグ `G-MXWPCHXW89` を読み込み、upstream の Discord へリンクし、`site/content/PRIVACY.md` で問い合わせ先を `jammaru/sakutto` にしている）、同サイトのみをビルドする `.github/workflows/site.yml`、および `.prettierignore` と `eslint.config.mjs` 内の `site/**` 指定。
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
   - **フォーク側の方針**: このプロジェクト自身の issue・セキュリティアドバイザリ・リリース・ファイルへのリンクには `https://github.com/yuzolabs/yu-sakutto-fork/...` を使用します。一方、特定の upstream issue、PR、Actions 実行、コミットへのリンクはフォーク側には存在しないため、`https://github.com/jammaru/sakutto/...` のまま残します（例: `docs/design/mlx-backend.md` の upstream issue #59 / #56、`docs/CI.md` の CI 実行表）。`jammaru/sakutto` の URL を一括置換しないでください。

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
