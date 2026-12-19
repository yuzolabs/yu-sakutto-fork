# 画面の翻訳

Sakutto は UI の文言を Chrome 拡張のロケールとして `public/_locales/<言語>/messages.json` に置いています。言語を足すのは文言の追加だけで、TypeScript の変更もビルド設定の変更も要りません。

English: [TRANSLATING.md](TRANSLATING.md)

## すでに入っている言語

| カタログ | 言語                     | 出どころ |
| -------- | ------------------------ | -------- |
| `en`     | 英語                     | 原本     |
| `ja`     | 日本語                   | 原本     |
| `ko`     | 韓国語                   | PLaMo    |
| `zh_CN`  | 中国語（簡体字）         | PLaMo    |
| `zh_TW`  | 中国語（繁体字）         | PLaMo    |
| `es`     | スペイン語               | PLaMo    |
| `pt_BR`  | ポルトガル語（ブラジル） | 手書き   |
| `fr`     | フランス語               | PLaMo    |
| `de`     | ドイツ語                 | PLaMo    |
| `it`     | イタリア語               | PLaMo    |
| `ru`     | ロシア語                 | PLaMo    |
| `vi`     | ベトナム語               | PLaMo    |
| `th`     | タイ語                   | PLaMo    |
| `id`     | インドネシア語           | PLaMo    |

上の表は画面の言語です。ページの訳先には、UI カタログを持たない PLaMo の「やさしい日本語」も選べます。

| 訳先      | 言語           | エンジン                                        |
| --------- | -------------- | ----------------------------------------------- |
| `ja-easy` | やさしい日本語 | PLaMo のみ。Chrome の内蔵翻訳では生成できません |

`pt_BR` だけ手書きです。PLaMo 3 Translate は `SUPPORTED_LANGUAGES` の 53 言語しか訳さず、`pt` は `CHROME_ONLY_LANGUAGES` に入っているためです。

## 既存の言語にキーを足す手順

1. `en/messages.json` にキーを足すか、文言を変えます。日本語を自分で書けるときは `ja` も自分で書きます。`ja` は原本側のカタログなので、機械翻訳を読まずに採用しません。
2. PLaMo 3 Translate をローカルで立てます。

   ```sh
   llama-server -m plamo-3-translate-0.8b-Q4_K_M.gguf -ngl 99 -c 4096 --port 11501
   ```

   スクリプトは `http://127.0.0.1:11501` に接続します。別の場所で動かすときは `SAKUTTO_PLAMO_URL` を設定します。

3. 不足分を埋めるスクリプトを実行します。

   ```sh
   pnpm i18n:fill
   ```

   PLaMo が訳せるカタログのうち、まだ入っていないキーだけを英語から下書きします。既存の訳は残し、`description` と `placeholders` は英語から複製し、`$TOKEN$` を落とした出力では止まります。ほかのカタログへ英語を仮置きしないでください。空いていることが新しいキーの印です。

4. 同じキーを `pt_BR` に手で訳します。PLaMo はポルトガル語に対応していないためで、スクリプトが `pt_BR` に足りないキーを表示します。
5. 機械翻訳の下書きは全部読み、文体と用語を直します。そのあと `pnpm i18n:check` と通常の確認を実行します。

既存キーの英語の意味を変えたときは、ほかのカタログには空きではなく古い訳が残っています。そのキーだけを作り直すには次を実行します。

```sh
pnpm i18n:fill --key <key> --force
```

`--force` は確認済みの `ja` も含めて上書きします。1 言語だけ作り直すときは `--locale <catalog>` を足してください。

## 言語を足す手順

1. 英語のカタログを複製します。

   ```sh
   cp -r public/_locales/en public/_locales/<言語>
   ```

   ディレクトリ名は Chrome の `_locales` の書き方に合わせます。小文字の言語コードと、必要なときだけ大文字の地域コードです（`pt_BR`、`zh_CN`、`zh_TW`）。

2. PLaMo でカタログの下書きを作り、`message` の値を確認します。ほかの項目はそのまま残します。

   ```sh
   pnpm i18n:draft <catalog> <plamo-language>
   ```

3. `src/shared/locales.ts` の `UI_LOCALES` にディレクトリ名を足します。ここがディレクトリと一致するまでテストは落ちるので、Chrome が選ばないカタログが混ざることはありません。

4. 確認します。

   ```sh
   pnpm test
   pnpm lint
   pnpm typecheck
   ```

## テストが守っていること

どれも好みの話ではなく、実際に壊れたか、壊れかけたものです。

**キーを落とさない。** キーが足りないと、`__MSG_<キー>__` がそのまま画面に出ます。`tests/locales.test.ts` が全カタログを英語と突き合わせます。

**`$TOKEN$` を落とさない。** 文言は `$NAME$` を含むことがあります。`placeholders` が各トークンと引数の位置を対応づけており、文言側の名前と宣言側のキーは大文字小文字を除いて一致する必要があります。

> 宣言していないトークンを文言が使っていると、Chrome は拡張機能そのものをインストールしません（`Failed to load extension … Variable $LANGUAGES$ used but not defined`）。実際に一度起きていて、当時のテストはどれも気づきませんでした。画面は Chrome ではなく JSON から描いていたためです。

`placeholders` があるキーは、英語の `placeholders` をそのまま複製してください。自分で足したり削ったりしないでください。

**ブランド名と製品名を変えない。** `extensionName` はどのカタログでも `Sakutto` で始まり、75 文字以内に収まります。拡張機能名は、表示される場所に文字数の上限があるためです。`extensionShortName` はどのカタログでも `Sakutto` です。`PLaMo`、`PFN`、`Preferred Networks`、`Chrome`、`WebGPU`、`MIT`、`NOTICE`、`CSV` はそのまま書きます。

**事実を変えない。** ライセンスに同意する前に読者が知る必要のある事実が 3 つあります。

- `onboardingCommercialRevenue` の売上の上限
- `plamoRegistrationLink` の PFN の登録フォーム
- `onboardingModelNote` の標準モデルのサイズ（`packages/models/src/catalog.ts` が原典）

訳すのは構いませんが、数値を丸めたり、やわらげたり、言い換えたりしないでください。

## 文体

画面は「何が起きるか」を書き、立派さを語りません。そこに合わせます。

- 結果を書く（例:「モデルの準備ができるまで、ページは原文のまま表示します」）。
- 感嘆符を使わない。宣伝的な形容詞を使わない。速度を約束しない。
- 英語の二人称に合わせます。日本語は です・ます です。
- Chrome の内蔵翻訳が実際のエンジンになるのは、PLaMo が訳せない言語の組み合わせだけで、Chrome のときだけです。Firefox ではその言語と文言を出しません（`privacyDestinationsFirefox`、`engineFirefoxSingleThread`、`tierCpu1`）。モデルの読み込み中に使えるもの、遅い PC の代わりになるもの、という書き方はしません。

この最後の点は、英語と日本語についてテストが見ています。言語を足すときは `onboardingUseNow` と `onboardingBridgeNote` をよく読んでください。

## PLaMo で下書きを作る

今入っている PLaMo 由来のカタログは、英語の文言を、拡張機能が同梱しているのと同じモデルに GPU 上で通して作り、そのあと目を通したものです。13 言語で用語がそろい、`$TOKEN$` とブランド名が残るのはこのためです。汎用のモデルではそうなりません。

同じことをする前に、2 点知っておいてください。

- **PLaMo は自分の 53 言語しか訳しません。** `SUPPORTED_LANGUAGES` の外の言語を渡すと、近い言語へ黙って訳します。`pt` を渡したらポーランド語になりました。コミットする前に出力を確かめてください。
- **信用せず、確認する。** 機械の出力でも、文体と「対訳表示」のような用語は母語の読者が見る必要があります。完成品ではなく下書きとして扱ってください。

## 変えてはいけないもの

`licenses/` には PLaMo Community License の原文が入っています。訳したり整形したりしないでください。同意の対象はその本文で、初回画面がリンクしているのは同梱の英語版と日本語版です。
