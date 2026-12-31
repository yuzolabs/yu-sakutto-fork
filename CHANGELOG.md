# Changelog

Release sections are added by `pnpm release`. Each section lists commit subjects since the previous `vX.Y.Z` tag.

## [2.4.0] - 2026-12-31

- Merge jammaru/sakutto v1.16.0 into the fork (#33)
- fix(x-body): Xの新しい画面に対応し、モデル準備完了後の翻訳開始漏れを修正 (#34)

## [2.3.0] - 2026-12-19

- Merge jammaru/sakutto v1.15.2 into the fork (#27)
- chore(deps-dev): bump vite from 7.3.7 to 7.3.8 in the npm-security group across 1 directory (#26)
- chore(deps-dev): bump vite from 7.3.7 to 7.3.8 in /examples/web-vite (#28)
- chore(deps): bump the npm-minor group across 1 directory with 11 updates (#29)
- ci: Dependabot の minor・patch 更新を必須チェック成功後に自動マージする (#30)

## [2.2.0] - 2026-12-05

- fix(wllama): sync verified wllama artifacts in linked git worktrees (#17)
- feat(x-body): replace persistent top bar with delayed status pill (#18)
- chore(deps): bump the npm-security group across 1 directory with 2 updates (#20)
- Merge jammaru/sakutto v1.12.0 into the fork (#21)
- feat(onboarding): add XBodySetting checkbox to setup ready screen (#22)

## [2.1.0] - 2026-11-30

### Features

- Scanned PDFs can now be translated on device using PP-OCRv6 through ONNX Runtime Web (WebGPU when available, otherwise WASM). PDFs that already have a text layer are translated directly as before without waiting for OCR; on pages that mix text and images, text is translated first and decorative images such as logos are skipped, and the "recognizing scanned page" message appears only on image-only pages. (#14)
- You can now download a translated PDF from a new toolbar button in the PDF reader. The exported `<basename>_<target language>.pdf` composites the translations onto the page images at high resolution with an invisible text layer so the text remains searchable and copyable; OCR pages are included, all pages finish translating before export (the toolbar shows how many pages are still being translated), failures are reported, and no network requests are made. (#14)
- Right-click an image and choose "Translate image with Sakutto" to open a panel with the recognized source text and its translation (supporting horizontal and vertical Japanese and English). Cross-origin images use canvas/CORS when possible, or fall back to a visible-tab capture using the one-time `activeTab` grant from that click without adding any new host permissions. (#14)
- On-device OCR offers a standard bundle (22.9 MB) and a high-accuracy bundle (138.6 MB), downloaded from Hugging Face with SHA-256 verification and resume support, and manageable per tier under Settings ("On-device OCR"; switching tiers downloads the selected models while other tiers stay until deleted). New installs download the standard OCR models alongside PLaMo during onboarding with separate progress rows; existing users who already have PLaMo are not sent a download on update, and instead see an inline "Download OCR model" button with progress in the reader and image panel when OCR is first needed, resuming recognition automatically once finished. (#14)
- Redesigned YouTube caption translation: on recorded videos (including auto-generated captions), Sakutto reads the player's timed-text track, translates ahead of playback, and displays each sentence in sync with the video without multi-second lag or dropped lines. Sentences are not cut mid-word or inside numbers such as `5.5`, short captions stay on screen for at least about 1.2 s, the original line is shown while a translation is still on its way, pure sound tags such as `[Music]` are not translated, CJK punctuation is joined without extra spaces, and live streams show a two-line original/translation overlay translated incrementally. (#14, #16)
- Redesigned the extension popup as a compact 340px single column built around one large main button that shows translation progress on the button itself, with keyboard shortcuts folded behind one expandable row, a layout that fits every supported language without scrolling, and protection against accidental double-clicks reverting a start. On `x.com` tabs, the main button stops or resumes X post translation and announces progress by X post count, while the explanation of what gets translated and the "stopped in this tab" notice appear in the card's note area; the popup no longer shows a progress bar, speed, or partial-result lines on any page (these remain on the page bar). (#16)

### Improvements

- Page translations no longer make the page jump: each sentence is shown as soon as it is translated while the block keeps its height until the paragraph is done, and in bilingual mode the translated line grows sentence by sentence. A new "How page translations appear" setting offers showing each sentence as soon as it is translated (default), swapping each paragraph once it is finished in one short motion, or showing text as it is translated as before; menus and tables still fill in line by line, and reduced motion fades translations in without movement. (#14)
- Improved PDF layout and reading speed: two-column papers (including staggered columns whose lines drift out of step) are handled per column so translations wrap inside their own column without overlapping or merging headings across columns, justified lines with wide word spacing stay in one piece, tight-leading prose is no longer mistaken for inline math, paragraphs wrapping around a small top-left icon keep the same wrapping in the reader and downloaded PDF, figure labels stay inside figures with captions placed below, words like `3D` or `2024年度` are not mistaken for headings, formula lines are left as they are, and stray OCR fragments are merged or dropped. The visible page is loaded, recognized and translated first, translations appear as they arrive, OCR results are cached and prefetched, and the Japanese UI now writes "PDF" in half-width characters, and new strings are translated into all 14 locales. (#14)
- For blocks translated line by line (X post bodies and prose `<pre>` blocks such as board comments), the hover tooltip now shows only the original line under the pointer—matching ordinary page paragraphs—and follows the pointer across lines, while keyboard focus on a link inside a post shows that link's line. When the line cannot be determined (missing hit-test API, pointer outside the block, or differing line counts between translation and original), the full block text is shown as before; ordinary paragraphs, bilingual mode, and tooltip dismissal (scroll, `Esc`, pointer down) are unchanged. (#15)

### Bug Fixes

- Fixed PDF text and layout handling: multi-digit chemical subscripts are restored, prose rows are kept when an orphan script line attaches downward, figure and table references are no longer misclassified as captions and overlong captions are split, inline-math line splits, display-math fragment overwrites, and footnote joining are fixed, Easy Japanese pieces are joined without a space, and short CJK paragraphs are treated as prose without touching layout. (#16)
- Whole-page translation now translates comment bodies on arca.live (text-only `<pre>` elements inside a board's comment area) while keeping their line breaks; real code blocks remain excluded. (#14)
- Local server streaming responses framed with CRLF or CR line endings (common on aiohttp/httpx-based OpenAI-compatible servers) now arrive token by token instead of all at once when the stream ends. (#14)
- PDFs whose `Content-Disposition` carries both `filename` and `filename*` now display the UTF-8 file name per RFC 6266. (#14)
- Fixed a race condition in onboarding where pressing Start before the first status check answered could let the stale pre-download response switch an already-downloading card to "paused" (showing "The download is paused" and a Resume button while the download actually ran); the initial check is now dropped once Start is requested so live progress is shown. (#16)

### Notes

- This release brings in upstream Sakutto v1.10.0 to v1.11.0 by `jammaru` (`jammaru/sakutto`), including fixes from upstream contributors `sabopura`, `RateteDev`, `Seyamalam`, `kiyoka`, and `KuljeetSinghXDA`. As with 2.0.0, this fork is not published to the Chrome Web Store or Firefox Add-ons. (#14, #16)
- There are no breaking changes: permissions (`offscreen`, `storage`, `unlimitedStorage`, `activeTab`, `scripting`, `contextMenus`; no install-time host permissions), the Chrome 125 minimum requirement, and the add-on ID (`sakutto@yuzolabs`) are unchanged, so this is an in-place update that keeps your existing PLaMo model without re-downloading it. (#14, #16)
- OCR model downloads start only on a user action (onboarding Start, Settings, or the inline download button), and nothing is uploaded. `PRIVACY.md` (opened by the in-app privacy policy link) was updated to cover PP-OCRv6 and image translation. (#14)

### Maintenance

- Added runtime dependencies `pdf-lib` and `@pdf-lib/fontkit` for translated-PDF export and `onnxruntime-web` for OCR, and packaged ONNX Runtime Web's WASM, the OCR character dictionary, and the M PLUS 1p font used for the exported PDF's text layer, making the extension package larger. (#14)
- Removed upstream's official website (its domain, Cloudflare deployment, Google Analytics tag, Discord links, and privacy page), its build workflow, and links pointing to upstream's add-on or privacy page under this fork's policy; updated the README contributors list with the new upstream contributors, added `docs/UPSTREAM_SYNC.md` and `AGENTS.md` describing how upstream changes are brought in, and corrected links to upstream issues and CI runs in the docs. (#14, #16)

### 日本語

- スキャン PDF を PP-OCRv6（ONNX Runtime Web。WebGPU が使えれば WebGPU、使えなければ WASM）により端末内だけで文字認識して翻訳できるようになりました。テキスト層がある PDF は従来どおり直接翻訳され OCR を待たせず、テキストと画像が混在するページではテキストを先に翻訳してロゴなどの装飾画像はスキップし、スキャンしたページを文字認識している旨の表示は、画像のみのページでだけ出ます。(#14)
- PDF リーダーの新しいツールバーボタンから、翻訳済み PDF をダウンロードできるようになりました。書き出される `<basename>_<target language>.pdf` はページ画像に訳文を高解像度で合成し、検索やコピーができるよう見えないテキスト層を重ねます。OCR ページも含まれ、書き出しの前にすべてのページの翻訳を完了し（ツールバーに翻訳中のページ数を表示します）、失敗した場合はそれを報告します。ネットワーク通信は行いません。(#14)
- 画像を右クリックして「Sakuttoで画像を翻訳」を選ぶと、認識した原文と訳文（縦書き・横書きの日本語および英語に対応）を表示するパネルが開きます。クロスオリジン画像は可能な場合は canvas/CORS を使い、できない場合はそのクリックで得られる 1 回限りの `activeTab` 権限で表示中タブをキャプチャするため、新しいホスト権限は追加されません。(#14)
- 端末内 OCR のモデルには、標準バンドル（22.9 MB）と高精度バンドル（138.6 MB）があります。Hugging Face から SHA-256 検証付きでダウンロードし、中断しても続きから再開できます。設定の「端末内OCR」でそれぞれ管理でき、切り替えると選んだ方のモデルをダウンロードし、ほかのモデルは削除するまで残ります。新規インストールでは、オンボーディングで PLaMo と一緒に標準 OCR モデルをダウンロードし、PLaMo と OCR の進捗を別々の行に表示します。すでに PLaMo をお使いの方がアップデートしただけではダウンロードは始まらず、OCR が最初に必要になったときにリーダーと画像パネルに進捗付きの「OCRモデルをダウンロード」ボタンが表示され、完了すると自動で認識を再開します。(#14)
- YouTube 字幕翻訳を刷新しました。録画（自動生成字幕を含む）ではプレイヤーの字幕トラックを読み込んで再生より先に翻訳し、数秒の遅れや字幕の欠落なしに文単位で動画と同期して表示します。単語の途中や `5.5` のような数値の中で文を切らず、短い字幕も約 1.2 秒以上表示し、翻訳が間に合わない間は原文を表示します。`[Music]` のような効果音タグだけの行は翻訳せず、CJK の句読点の隣でつなぐときにスペースを入れません。ライブ配信では流れる字幕を逐次翻訳して原文・訳文の 2 行オーバーレイで表示します。(#14, #16)
- 拡張機能のポップアップを幅 340px のコンパクトな 1 列に再設計し、ボタン自体に翻訳の進捗を表示する大きなメインボタンを中心に配置しました。キーボードショートカットは展開可能な 1 行に折りたたまれ、すべての対応言語でスクロールせずに収まり、誤ったダブルクリックで翻訳開始が元に戻ることもなくなりました。`x.com` のタブではメインボタンが X 投稿の翻訳を停止／再開し、進捗の読み上げは X 投稿の件数を数え、翻訳対象の説明と「このタブでは停止中」の通知はカードの注記エリアに表示されます。ポップアップにはどのページでも進捗バー・速度・途中結果の行を表示しなくなりました（ページバーには引き続き表示されます）。(#16)
- ページ翻訳で画面ががたつかなくなりました。訳された文ごとにすぐ表示しつつ段落が終わるまでブロックの高さを保ち、対訳モードでは訳文の行が文ごとに伸びていきます。新しい設定「ページの訳文の出し方」では、訳された文ごとにすぐ表示する（既定）、段落の訳ができてから短い動きで 1 回だけ入れ替える、従来どおりできた分から表示する、の 3 つから選べます。メニューや表は引き続き 1 行ずつ表示され、視差効果を減らす設定が有効な場合は動きなしでフェード表示されます。(#14)
- PDF のレイアウトと体感速度を改善しました。二段組の論文（行の位置が左右でずれた段も含む）を段ごとに処理して訳文が段内で折り返されて隣の段に重なったり左右の見出しが結合されたりしないようにし、単語間隔が広い両端揃えの行を分割せず、行間の詰まった本文をインライン数式と誤認せず、左上の小さなアイコンを回り込む段落はリーダーでもダウンロード PDF でも同じ回り込みを保ちます。図中のラベルは図内に収めてキャプションをその下に独立したブロックとして配置し、`3D` や `2024年度` のような語を見出しと誤認せず、数式の行はそのまま残し、OCR のちぎれた断片は直前の段落に結合するか削除します。表示中のページを優先して読み込み・認識・翻訳して届いた順に表示し、OCR 結果をキャッシュおよび先読みし、日本語 UI の「PDF」表記を半角に統一して新しい文言を 14 ロケールに翻訳しました。(#14)
- 1 行ずつ翻訳されるブロック（X の投稿本文や掲示板のコメントなどの本文 `<pre>` ブロック）では、ホバー時のツールチップがブロック全体ではなくポインター下の原文行のみを表示し（通常のページ段落と同じ粒度）、ブロック内で行を移動すると追従するようになりました。投稿内のリンクにキーボードフォーカスを当てるとそのリンクの行を表示します。行を特定できない場合（ヒットテスト API がない、ポインターがブロック外、訳文と原文で行数が異なる）は従来どおりブロック全体のテキストを表示します。通常の段落、対訳モード（訳文コピーにはツールチップなし）、ツールチップの非表示操作（スクロール、`Esc`、ポインター押下）は変更ありません。(#15)
- PDF のテキスト抽出とレイアウト処理を修正しました。複数桁の化学式の下付き文字を復元し、下に続く孤立したスクリプト行があっても本文の行を保持し、図や表への参照をキャプションと誤判定しないようにして長すぎるキャプションを分割し、インライン数式の行分割・ディスプレイ数式の断片による上書き・脚注の結合を修正し、やさしい日本語の断片をスペースなしでつなぎ、短い CJK の段落はレイアウトを変えずに本文として扱うようにしました。(#16)
- ページ全体の翻訳で、arca.live のコメント本文（掲示板のコメント欄にある文字のみの `<pre>` 要素）を改行を保ったまま翻訳するようになりました。本物のコードブロックは引き続き対象外です。(#14)
- CRLF または CR の改行で区切られたローカルサーバーのストリーミング応答（aiohttp/httpx ベースの OpenAI 互換サーバーなど）が、ストリーム終了時にまとめてではなくトークンごとに届くようになりました。(#14)
- `Content-Disposition` に `filename` と `filename*` の両方が含まれる PDF で、RFC 6266 に従い UTF-8 のファイル名を表示するようになりました。(#14)
- オンボーディングで最初の状態確認が返る前に「開始」を押すと、ダウンロード前の古い応答がすでにダウンロード中のカードを「一時停止」に切り替えてしまい、実際にはダウンロードが進んでいるのに「ダウンロードを中断しました。続きから再開できます。」と「再開」ボタンが表示されたままになる競合を修正しました。開始が要求されたあとは初回の確認結果を捨て、ダウンロードの実際の進捗を表示します。(#16)
- このリリースでは `jammaru` 氏によるオリジナル版 Sakutto v1.10.0〜v1.11.0（`jammaru/sakutto`）を取り込んでおり、オリジナル版のコントリビューターである `sabopura`、`RateteDev`、`Seyamalam`、`kiyoka`、`KuljeetSinghXDA` 各氏の修正が含まれています。2.0.0 と同様、本フォークは Chrome ウェブストアおよび Firefox Add-ons には公開していません。(#14, #16)
- 破壊的変更はありません。権限（`offscreen`、`storage`、`unlimitedStorage`、`activeTab`、`scripting`、`contextMenus`、インストール時のホスト権限なし）、Chrome 125 以上の動作要件、アドオン ID（`sakutto@yuzolabs`）はすべて変更されていないため、既存のインストールがそのまま更新され、端末内にある既存の PLaMo モデルも再ダウンロードされずにそのまま使えます。(#14, #16)
- OCR モデルのダウンロードはユーザー操作（オンボーディングの「開始」、設定、またはインラインボタン）によってのみ開始され、外部へのアップロードは一切行われません。PP-OCRv6 および画像翻訳に対応するため `PRIVACY.md`（アプリ内のプライバシーポリシーリンクから開きます）を更新しました。(#14)
- 翻訳済み PDF 書き出し用の `pdf-lib`・`@pdf-lib/fontkit` と OCR 用の `onnxruntime-web` をランタイム依存関係として追加し、ONNX Runtime Web の WASM、OCR 文字辞書、および書き出し PDF のテキスト層に使う M PLUS 1p フォントを同梱したため、拡張機能パッケージのサイズが増加しました。(#14, #16)
- 本フォークの方針に基づき、オリジナル版の公式サイト（ドメイン、Cloudflare デプロイ、Google Analytics タグ、Discord リンク、プライバシーページ）、そのビルドワークフロー、およびオリジナル版のアドオンやプライバシーページへのリンクを削除しました。また、README のコントリビューター一覧に新しいオリジナル版コントリビューターを追加し、アップストリームの取り込み手順をまとめた `docs/UPSTREAM_SYNC.md` と `AGENTS.md` を追加し、ドキュメント内のオリジナル版 Issue や CI 実行へのリンクを修正しました。(#14, #16)

## [2.0.0] - 2026-11-29

### Breaking changes

- Chrome 125 or later is now required (was 116). The PDF reader ships pdf.js 6, whose legacy build targets Chrome 125+. (#2)
- The Firefox add-on ID is now `sakutto@yuzolabs` (was `sakutto@jammaru`, which belongs to upstream Sakutto on AMO). This fork is therefore a separate add-on and does not replace or update an installed upstream copy. (#8)

### Features

- Translate posts on x.com on your device (Chrome only, off by default). Turning the feature on in Settings requests access to `https://x.com/*` only, unless the all-sites grant already covers it. You can stop translation for the current tab from the popup or the page bar and resume it from the popup; reloading the page starts it again. (#5)
- On x.com, Sakutto translates post text (including replies, quoted posts, and "Show more" text), Community Notes, X Articles, and article previews when their language differs from the target, while leaving display names, trends, X's interface, polls, other link cards, and image alt text untouched. Multi-line posts keep their line breaks and blank lines, X Articles are translated from the top with headings translated as headings instead of merged with surrounding paragraphs, and posts on photo pages are no longer re-translated repeatedly when reply rows beside the photo unmount. (#5, #6, #9, #12)
- When X shows a Grok translation instead of the original, Sakutto clicks X's "Show original" control once per item near the screen (when X's interface is in Japanese or English) and translates the original with PLaMo. It calls no X API and changes no account settings. (#5)

### Improvements

- When a block is removed from the page, only the requests carrying that block are aborted while other blocks keep translating. When a long block's request restarts, pieces that already finished are kept instead of being translated again. (#9)

### Bug Fixes

- A generated token containing an invalid UTF-8 byte no longer aborts every translation in flight; the byte becomes a replacement character (U+FFFD) in that text. A failed action in the translation runtime now fails only its own request instead of every request, and is no longer mistaken for a lost GPU. (#10)
- When the translation runtime crashes for a reason other than a lost GPU, Sakutto restarts it on the same settings instead of stepping down from WebGPU to fewer parallel slots or the CPU. A paragraph that keeps crashing the runtime is isolated: it keeps its source text, marked as an error, and the rest of the page is translated. (#11)
- Choosing the Performance mode again now clears earlier GPU-loss history, so the first GPU loss after a mode change reloads the chosen mode. When repeated GPU losses move translation to the CPU, the WebGPU diagnostic in Settings keeps the error text. (#11)

### Notes

- This is the first release of this fork, based on upstream Sakutto v1.9.1 (jammaru/sakutto). Changes released upstream in 1.10.0 and later (such as scanned-PDF OCR, translated-PDF download, and redesigned YouTube captions) are not included, and this fork is not published to the Chrome Web Store or Firefox Add-ons.
- The in-app privacy policy link in onboarding and Settings now opens this repository's PRIVACY.md, which covers the x.com permission. Questions go to a GitHub issue form, and links to upstream's Discord were removed. (#8)

### Maintenance

- Updated pdf.js from 4.10 to 6.5 for the PDF reader, and updated development dependencies. (#2, #13)
- Test and benchmark builds now go to `.output/fixture` so they no longer overwrite a release build loaded as an unpacked extension from `.output/chrome-mv3`. (#7)

### 日本語

- Chrome 125 以降が必要になりました（従来は 116 以降）。PDF リーダーに同梱している pdf.js 6 のレガシービルドが Chrome 125 以降を対象としているためです。(#2)
- Firefox のアドオン ID を `sakutto@yuzolabs` に変更しました（従来は AMO 上のオリジナル版 Sakutto に属する `sakutto@jammaru` でした）。このフォークは別アドオンとして扱われるため、インストール済みのオリジナル版を置き換えたり更新したりしません。(#8)
- x.com 上の投稿をデバイス上で翻訳できるようになりました（Chrome のみ、初期設定はオフ）。設定ページで有効にすると、すべてのサイトへのアクセスがすでに許可されている場合を除き、`https://x.com/*` のみにアクセス権を求めます。現在のタブでの翻訳はポップアップまたはページバーから停止でき、ポップアップから再開できます。ページを再読み込みすると翻訳が再び開始されます。(#5)
- x.com では、言語が翻訳先と異なる場合に投稿本文（返信、引用ポスト、「さらに表示」のテキストを含む）、コミュニティノート、X 記事、記事プレビューを翻訳します。表示名、トレンド、X の画面 UI、投票、その他のリンクカード、画像の代替テキストは翻訳しません。複数行の投稿では改行と空行が保たれ、X 記事は先頭から翻訳されて見出しが前後の段落に結合されず見出しとして翻訳されます。また、写真ページで返信行がアンマウントされても投稿が繰り返し再翻訳されなくなりました。(#5, #6, #9, #12)
- X が原文ではなく Grok による翻訳を表示している場合、画面付近の項目ごとに X の「原文を表示」を一度だけクリックし（X の UI が日本語または英語の場合）、PLaMo で原文を翻訳します。X の API は呼び出さず、アカウント設定も変更しません。(#5)
- ページからブロックが削除された際、そのブロックを含むリクエストのみを中止し、他のブロックの翻訳は継続するようにしました。長いブロックのリクエストがやり直される場合は、すでに完了した部分を再翻訳せず保持します。(#9)
- 生成されたトークンに不正な UTF-8 バイトが含まれても、進行中のすべての翻訳が中止されなくなりました（該当箇所は置換文字 U+FFFD になります）。翻訳ランタイムでのアクション失敗も、すべてのリクエストではなく該当リクエストのみを失敗とし、GPU ロストと誤認しないようにしました。(#10)
- GPU ロスト以外の理由で翻訳ランタイムがクラッシュした場合、WebGPU から並列数の削減や CPU へ段階的に落とすのではなく、同じ設定のままランタイムを再起動するようにしました。クラッシュを繰り返す段落は隔離され、原文のままエラー表示とし、ページの残りの部分を翻訳します。(#11)
- 動作モードを選び直すと過去の GPU ロスト履歴を消去し、変更後の最初の GPU ロストでは選んだモードのまま再読み込みするようにしました。GPU ロストが繰り返されて CPU へ移行した場合も、設定ページの WebGPU 診断にエラー内容が残ります。(#11)
- これはオリジナル版 Sakutto v1.9.1（jammaru/sakutto）をベースにした本フォークの初回リリースです。オリジナル版の 1.10.0 以降で追加された変更（スキャン PDF の OCR、翻訳済み PDF のダウンロード、YouTube 字幕の再設計など）は含まれておらず、Chrome ウェブストアや Firefox Add-ons には公開していません。
- アプリ内（オンボーディングおよび設定）のプライバシーポリシーリンクは、x.com の権限について記載した本リポジトリの PRIVACY.md を開くようになりました。質問は GitHub の Issue フォームで受け付け、オリジナル版の Discord へのリンクは削除しました。(#8)
- PDF リーダー向けに pdf.js を 4.10 から 6.5 へ更新し、開発用依存関係も更新しました。(#2, #13)
- テストおよびベンチマーク用のビルド出力先を `.output/fixture` に変更し、`.output/chrome-mv3` から非パッケージ拡張機能として読み込んだリリースビルドを上書きしないようにしました。(#7)

## [1.16.0] - 2026-12-28

### Improvements

- **Translate any area of the screen with OCR.** Drag a rectangle on the page to translate text that cannot be selected, such as slides in a video, comics or diagrams drawn on a canvas, or text that cannot be right-clicked. Start it from the new "Translate screen area" button in the popup, from the page's right-click menu, or from the `translate-region` shortcut, which has no default key and can be assigned in the browser's shortcut settings. The selected area is captured and recognized on your device, and the result appears in the image translation panel below the selection. Esc or a right-click cancels the selection. (#381)
- **Text translation detects the input language and translates automatically.** On the text translation page, the language of the text you type is detected. If it is the same as the saved target language, the target switches automatically, for example from Japanese to English when you type Japanese while Japanese is the target. Translation starts 700 ms after you stop typing, and it waits while you are converting text with an IME. A language you choose yourself is kept until you clear the text, and the automatic switch does not change your saved setting. (#383)
- **The text you are reading is translated first.** When you start translating in the middle of a long page, the paragraphs on screen are sent first. In PDFs, the page you are viewing is given the next free slot, so jumping to a later page no longer waits for the pages before it. (#349)
- **Faster CPU translation without changing the translations.** Relaxed SIMD is now enabled by default in browsers that support it, and wasted thread waiting and conversions in CPU translation are reduced. Translations stay the same as before. (#373, closes #372, thanks @hayatosc; #376, closes #375, thanks @hayatosc)
- **The popup no longer shows the unofficial PLaMo notice.** The notice saying that Sakutto is unofficial and not affiliated with Preferred Networks, together with "Built with PLaMo", is removed from the toolbar popup, which makes the popup shorter. The notice is still shown on the settings page, the onboarding page, and the text translation page. (#387)

### Bug Fixes

- **Short posts on X keep the original in bilingual view.** Short X posts were replaced instead of shown side by side with the original. They now keep the original in bilingual view. When a post is replaced, its own language setting is switched to the translation's language so the translation is drawn with the right font, and it is restored with the original. (#384, closes #382)
- **Read-only article bodies written with Slate or Plate are translated.** Article pages that mark their read-only editor body as not translatable are now translated, while editable editors, code, and other excluded content stay unchanged. (#370)
- **Custom caption sites match regardless of letter case.** A custom caption host written with uppercase letters, such as `WWW.Example.com`, now matches. Wildcard entries and URLs that contain a user name or password are rejected. (#363, thanks @inanitynoupcase)
- **The local server can no longer redirect translation requests elsewhere.** Requests to the local server you configured are not resent to another address if that server answers with a redirect. Expired stored PDFs are also cleaned up when the browser starts. (#374)

### Thanks

- @hayatosc — faster CPU translation with Relaxed SIMD and less wasted work (#373, #376)
- @inanitynoupcase — custom caption host matching (#363)

### 日本語

- **画面の好きな範囲をドラッグして OCR 翻訳できるようになりました。** 動画内のスライド、canvas で描かれた漫画や図表、右クリックできない文字など、選択できない文字も翻訳できます。ポップアップの「画面の範囲を翻訳」ボタン、ページの右クリックメニュー、またはショートカット（`translate-region`。初期キーは未設定で、ブラウザのショートカット設定から割り当てられます）から起動し、範囲をドラッグすると、その部分を端末内で読み取って、選択範囲の下に訳文を表示します。Esc キーか右クリックで中止できます。(#381)
- **テキスト翻訳で、入力した言語を自動判定して翻訳するようになりました。** 入力したテキストの言語を判定し、保存している翻訳先の言語と同じ場合は、翻訳先を自動で切り替えます。たとえば翻訳先が日本語のときに日本語を入力すると、英語に切り替えて翻訳します。入力を止めてから 700 ms で翻訳を始め、IME で変換している間は待ちます。自分で選んだ言語はテキストを消すまで保たれ、自動切り替えで設定が書き換わることはありません。(#383)
- **読んでいる場所を先に翻訳するようになりました。** 長いページの途中から翻訳を始めたとき、画面に表示されている段落を先に翻訳します。PDF でも表示中のページを次の空き枠で優先するので、後ろのページへ移動したときに前のページの翻訳を待たされにくくなりました。(#349)
- **訳文を変えずに、CPU での翻訳が速くなりました。** 対応しているブラウザで Relaxed SIMD を既定で有効にし、CPU 翻訳で無駄になっていたスレッドの待ち時間や変換を減らしました。訳文はこれまでと同じです。(#373、#372 を解決、@hayatosc さんの貢献 / #376、#375 を解決、@hayatosc さんの貢献)
- **ポップアップから非公式表記を外しました。** ツールバーのポップアップに表示していた「PLaMo の開発元 Preferred Networks とは関係のない非公式の拡張機能です。」と「Built with PLaMo」を削除し、ポップアップの高さを減らしました。この表記は設定ページ、オンボーディング、テキスト翻訳ページに引き続き表示されます。(#387)
- **X の短い投稿でも、対訳表示で原文が残るようになりました。** 短い X の投稿が、原文と並べて表示されずに置き換えられていた問題を修正しました。また、投稿を訳文に置き換えたときに、投稿自体の言語設定を訳文の言語に切り替え、訳文が適切なフォントで表示されるようにしました。原文に戻すと元の設定に戻ります。(#384、#382 を解決)
- **Slate や Plate で書かれた読み取り専用の記事本文も翻訳されるようになりました。** 読み取り専用のエディタ本文を翻訳対象外として指定している記事ページでも本文を翻訳します。編集できるエディタやコードなど、これまで除外していた部分は変わりません。(#370)
- **独自の字幕サイトで、大文字・小文字が違っても一致するようになりました。** `WWW.Example.com` のように大文字を含むホスト名でも一致します。ワイルドカードを含む入力や、ユーザー名やパスワードを含む URL は受け付けなくなりました。(#363、@inanitynoupcase さんの貢献)
- **ローカルサーバーが翻訳リクエストを別の宛先へ転送できなくなりました。** 設定したローカルサーバーがリダイレクトを返しても、リクエストが別のアドレスへ再送されません。また、ブラウザの起動時に期限切れの保存済み PDF を削除するようにしました。(#374)
- 謝辞: このリリースに貢献してくださった @hayatosc さん（#373、#376）、@inanitynoupcase さん（#363）、ありがとうございました。

## [1.15.3] - 2026-12-21

### Improvements

- **Pause and resume page translation midway.** While a long page is being translated, you can pause to keep the blocks already translated and leave the rest in the original language. Resume continues with the remaining blocks, and restoring the page still returns the whole page to the original. (#365)
- **In-place selection translation works for more selections.** When the optional setting shows selection translations in place, selections that start or end inside links or other inline formatting, and selections that span several paragraphs, are now replaced on the page instead of falling back to the popup. (#365)

### Bug Fixes

- **Selections across several blocks keep their layout when replaced in place.** Selecting across a heading and list items, for example, no longer packs the whole translation into the first block and leaves the following blocks empty. Each block is translated and replaced separately, and Esc or a click elsewhere restores all of them together. (#366)

### 日本語

- **ページ翻訳を途中で一時停止・再開できるようになりました。** 長いページを翻訳している途中で一時停止すると、訳し終えたブロックは訳文のまま残り、残りのブロックは原文のままになります。再開すると残りの翻訳を続け、「原文に戻す」はこれまでどおりページ全体を原文に戻します。(#365)
- **選択した訳文のページ上への置き換えが、より多くの選択範囲で効くようになりました。** 設定をオンにして選択した訳文をページ上に表示するとき、リンクなどの書式の途中から始まる・終わる選択や、複数の段落をまたぐ選択でも、ポップアップに切り替わらずページ上で訳文に置き換わります。(#365)
- **複数のブロックをまたいで選択してページ上で置き換えたとき、レイアウトが崩れなくなりました。** たとえば見出しと箇条書きをまたいで選択した場合に、訳文全体が先頭のブロックに詰め込まれて後続のブロックが空になることがなくなりました。ブロックごとに翻訳して置き換え、Esc キーか別の場所のクリックでまとめて元に戻します。(#366)

## [1.15.2] - 2026-12-18

### Improvements

- **Selection translations can be shown in place.** An optional setting replaces the highlighted text with its translation instead of opening the popup. Dismissing the selection, selecting something else, or restoring the page brings the original back. (#327, closes #37, thanks @jyhro)

### Bug Fixes

- **Replace view no longer shows the original text on hover by default.** Hovering or focusing a translated block no longer opens the original-text tooltip unless the new setting is turned on. Bilingual view and the selection icon are unchanged. (#364)

### Thanks

- @jyhro — selection translations shown in place (#327)

### 日本語

- **選択した訳文をページ上に表示できるようになりました。** 設定をオンにすると、ポップアップの代わりに、選択した原文を訳文で置き換えます。選択を解除するか、別の場所を選ぶか、ページを元に戻すと原文に戻ります。(#327、#37 を解決、@jyhro さんの貢献)
- **置換表示で、訳文にマウスを載せても原文のポップアップが出なくなりました。** 新しい設定をオンにしない限り、訳文にマウスを重ねたりフォーカスしたりしても原文のポップアップは表示されません。対訳表示と選択アイコンの動作は変わりません。(#364)
- 謝辞: このリリースに貢献してくださった @jyhro さん（#327）、ありがとうございました。

## [1.15.1] - 2026-12-15

### Improvements

- **PDF: book and reference metadata.** Publication places in book-style references are recognized, and reference titles split across a page break are joined and translated as one title. (#342, closes #186, thanks @kiyoka; #343, closes #341, thanks @kiyoka)
- **PDF: rotated and sideways text.** Sideways labels map to their bounds on the page, and rotated figures no longer confuse obstacle detection around captions. (#345, closes #183, thanks @kiyoka)
- **PDF: text stays inside diagrams and bordered panels.** Translated lines respect diagram boxes and bordered paragraphs so wording does not spill outside the original frame. (#347, closes #346, thanks @kiyoka)
- **PDF: faster multipage translation.** Repeated diagnostics are reduced, lookahead prioritizes the page you are reading, and scrolling favors the visible page over far-ahead work. (#348, #356, #358)
- **PDF: steadier bilingual reading and export.** Side-by-side selection and concise table retries survive streaming and focus changes; export avoids flooding the viewer with offscreen canvases; duplicate OCR raster work is skipped when appropriate. (#350, #352, #357)
- **Page translation uses less overhead.** Temporary allocations during text sanitization and token estimates are reduced, and progress updates batch more efficiently. (#344)
- **Lighter typing and YouTube captions.** A focused compose field is not fully rescanned on every keystroke, and caption discovery skips redundant player searches on text-only video updates. (#351, #353)
- **Cleaner cancel paths for models and OCR.** Stale model loads are dropped after release or deletion, deleted-model status stays correct, and OCR engines that finish starting after cancellation are disposed. (#354, #355)
- **WebGPU matrix batches are ordered for throughput.** Quantized matrix-vector work is interleaved by output row. (#359)

### Bug Fixes

- **PDF: framed fitting for translated text.** Enclosing frames are preserved so translated text can be fitted inside diagram boxes and bordered paragraphs. (pairs with #347; library layout in `@sakutto/pdf`)

### Thanks

- @kiyoka — book references, page-break titles, rotated text, diagram borders (#342, #343, #345, #347)

### 日本語

- **PDF: 書籍・参考文献のメタデータ。** 書籍形式の参考文献で出版地を認識し、改ページで分断された文献タイトルは 1 本のタイトルとしてつなげて翻訳します。(#342、#186 を解決、@kiyoka さんの貢献 / #343、#341 を解決、@kiyoka さんの貢献)
- **PDF: 回転・横向きの文字。** 横向きラベルはページ上の範囲に合わせ、回転した図がキャプション周辺の検出を乱しにくくなります。(#345、#183 を解決、@kiyoka さんの貢献)
- **PDF: 図と枠付きパネル内に訳文を収める。** 図の枠や段落の罫線内に訳文を収め、枠の外へはみ出す表示を減らします。(#347、#346 を解決、@kiyoka さんの貢献)
- **PDF: 複数ページの翻訳が速くなりました。** 診断の繰り返しを減らし、先読みは読んでいるページを優先し、スクロール中は見えているページを重視します。(#348、#356、#358)
- **PDF: 二言語表示と書き出しの安定性。** ストリーミング中も二言語の選択を保ち、表の簡潔リトライもフォーカス変更で失われにくくなります。書き出しで画面外キャンバスを増やしすぎず、不要な OCR ラスター取得も避けます。(#350、#352、#357)
- **ページ翻訳のオーバーヘッドを削減。** テキスト整形やトークン見積もりの一時的な割り当てを減らし、進捗更新もまとめて行います。(#344)
- **入力中のページと YouTube が軽くなりました。** 入力欄にフォーカスがあるときは全文スキャンを避け、YouTube ではテキストのみの更新でプレイヤー検索を繰り返しません。(#351、#353)
- **モデル読み込みと OCR のキャンセル後の後始末。** 解放・削除後の古い読み込みを捨て、削除済みモデルの表示を正しく保ち、キャンセル後に初期化が終わった OCR エンジンも破棄します。(#354、#355)
- **WebGPU の行列バッチ順を改善。** 量子化 mat-vec を出力行ごとに交互に並べ、GPU 処理を安定させます。(#359)
- **PDF: 枠内に収めるためのフレーム処理。** 図や枠付き段落の外枠を保ち、訳文を枠内に収めやすくします。(#347 と対になるレイアウト改善)
- 謝辞: このリリースに貢献してくださった @kiyoka さん（#342、#343、#345、#347）、ありがとうございました。

## [1.15.0] - 2026-12-11

### Improvements

- **OCR is much faster on WebGPU.** The bundled OCR engine was replaced with WarpOCR. Recognition is dramatically faster on WebGPU with equal or better accuracy, the extension package is about 45 MB smaller because large ONNX Runtime Web assets are no longer shipped, and privacy-policy wording for OCR was updated to match the new on-device engine. README, setup docs, and the public site now link to the WarpOCR project wherever OCR is described. (#334, #339)
- **Text translation page: open local PDFs and a wider layout.** The typed translation page supports Text and PDF modes. You can drop or choose a PDF from your computer; it is stored locally and opened in the PDF reader without new host permissions. The page uses a wider workspace aligned with the settings style, with taller panes and a larger drop zone. (#340)
- **Translation runs faster on CPU and WebGPU.** The in-browser engine uses improved WebGPU kernels and SIMD matrix math, and multi-core CPU decoding can use four parallel slots instead of one on supported tiers. (#318, thanks @sabopura)
- **Pages feel more responsive while translating.** Visible text is prioritized, scrolling can interrupt off-screen batches, startup reuses cached GPU checks and parallelizes initialization, single-thread CPU modes defer off-screen work, and easy Japanese translations are cached correctly again. (#319, thanks @sabopura)
- **Fewer tokens are spent on formatting noise.** Inline placeholders use compact single-token HTML tags, and footnote markers or domain suffixes at the edges of a sentence are peeled off before translation and restored afterward. (#320, thanks @sabopura)
- **GitHub source views keep code untranslated.** On `github.com` file pages, explanatory comments are translated by default while code, settings, and commented-out lines stay in the original language. Site rules include a switch to turn this off and return to translating the whole file. (#332, thanks @fuu-6666)

### Bug Fixes

- **Selection translation handles HTML-like text in the selection.** Selections that contain fragments such as `<div>` or `<span>` in the copied text are split for translation instead of being sent as one oversized piece that fails with “could not translate this selection.” (#338)
- **PDF: long table labels fit in their cells.** When a header or label is too wide even at the smallest normal font size, Sakutto retries once with a compact phrasing so the translation paints inside the cell instead of showing an overflow marker. (#325, closes #269)
- **PDF: sparse table group headers use the right column width.** Headers above row-group columns that only span part of a table now extend to the adjacent detail column so translations such as short English labels render inside the header cell. (#326, closes #269, thanks @kiyoka)
- **PDF: two-column gutters on reference layouts.** Gutter detection works on staggered two-column pages when numbered references appear on only one side or the trailing column is shorter than usual, without splitting hanging indents or full-width table bands. (#330, thanks @kiyoka)
- **Settings: translation engine choice stays selected.** When you open or cancel the experimental local-server confirmation dialog, the radio buttons reflect your saved built-in versus local-server choice instead of appearing unchecked. (#335)

### Thanks

- @kiyoka — PDF table headers and column gutters (#326, #330)
- @fuu-6666 — GitHub comment-only translation (#332)
- @sabopura — engine speed, responsiveness, and placeholder compaction (#318, #319, #320)

### 日本語

- **WebGPU 上の OCR が大幅に速くなりました。** 同梱の OCR エンジンを WarpOCR に置き換えました。WebGPU では認識が大幅に速くなり、精度は同等かそれ以上です。ONNX Runtime Web 用の大きな資産を同梱しなくなったため、拡張機能のパッケージは約 45 MB 小さくなります。OCR に関するプライバシーポリシーの表現も、新しいオンデバイスエンジンに合わせて更新しました。README・セットアップ手順・公開サイトでは、OCR の説明がある箇所から WarpOCR プロジェクトへリンクします。(#334、#339)
- **テキスト翻訳ページでローカル PDF を開け、レイアウトが広くなりました。** 入力欄の翻訳ページはテキストと PDF のモードがあります。パソコン上の PDF をドロップまたは選択すると、ローカルに保存され、新しいホスト権限なしで PDF リーダーで開けます。設定画面に近いスタイルの広いワークスペース、高い入力域、大きなドロップ領域を使います。(#340)
- **CPU と WebGPU 上の翻訳が速くなりました。** ブラウザ内エンジンは WebGPU カーネルと SIMD 行列演算の改善を取り込み、対応する CPU ティアではマルチコアで最大 4 枠の並列デコードが使えます。(#318、@sabopura さんの貢献)
- **翻訳中のページが操作しやすくなりました。** 画面内のテキストを優先し、スクロールで画面外のバッチを中断できます。起動時は GPU 検証の結果を再利用して初期化を並列化し、1 スレッド CPU では画面外の処理を後回しにします。やさしい日本語の訳もキャッシュから正しく返るようになりました。(#319、@sabopura さんの貢献)
- **書式用のトークン消費を抑えました。** インラインのプレースホルダは 1 トークンの HTML タグに短縮し、文頭・文末の脚注番号やドメイン表記は翻訳前に外して訳後に戻します。(#320、@sabopura さんの貢献)
- **GitHub のソース表示でコードは翻訳しません。** `github.com` のファイルページでは、説明コメントだけを既定で翻訳し、コード・設定値・コメントアウトされた行は原文のまま残します。サイトごとの設定でオフにすると、従来どおりファイル全体を翻訳対象に戻せます。(#332、@fuu-6666 さんの貢献)
- **選択範囲の翻訳で HTML 風の文字列を正しく分割します。** コピーした本文に `<div>` や `<span>` などが含まれていても、1 つの大きな piece のまま送って失敗しにくくなりました。(#338)
- **PDF: 長い表ラベルがセルに収まります。** 通常の最小フォントでも幅に収まらない見出しやラベルは、一度だけ簡潔な表現で翻訳し直し、オーバーフロー表示ではなくセル内に描画します。(#325、#269 を解決)
- **PDF: 疎な行グループの表見出し幅を修正しました。** 表の一部列だけにまたがる見出しは、隣の詳細列まで幅を取るため、短い英語ラベルなどが見出しセル内に表示されます。(#326、#269 を解決、@kiyoka さんの貢献)
- **PDF: 参考文献レイアウトの段間ガター検出を改善しました。** 片側だけに番号付き参考文献がある 2 段組や、最終段が短いページでも段間を検出し、ぶら下げインデントや全幅の表を誤って切断しにくくしました。(#330、@kiyoka さんの貢献)
- **設定: 翻訳エンジンの選択が外れません。** 実験的ローカルサーバーの確認ダイアログを開いたりキャンセルしたりしても、内蔵とローカルサーバーのラジオは保存済みの選択を示します。(#335)
- 謝辞: このリリースに貢献してくださった @kiyoka さん（#326、#330）、@fuu-6666 さん（#332）、@sabopura さん（#318、#319、#320）、ありがとうございました。

## [1.14.0] - 2026-12-08

### Improvements

- **Settings page overhauled.** The options page is now split into seven pages with a sidebar, and each page has its own address so you can open it directly. Site rules are added from a dialog, the model page is grouped into translation, OCR, storage, and engine sections, and the input translation page includes a short guide and a confirmation before it is turned on. (#295, thanks @RateteDev)
- **The page translation bar can now be closed.** The bar at the top of the page has an × button, and the page translation settings include "Show the page translation bar" to bring it back. Hiding it keeps the translated text and hides the normal progress and completion bars in every tab; messages that need attention, such as a missing model or an engine error, still appear and do not show the × button. (#317)
- **Pages translate faster.** Identical text is translated once and shared, completed translations come from a faster cache, prompts with the same beginning reuse the work already done, and visible blocks keep their place ahead of background work. (#306, #307, #308, #310, #316)
- **Translation and OCR stay responsive.** Translation updates share one connection and arrive in small batches, and OCR yields to the page while processing similar text boxes together, so scrolling and controls keep working on long documents. (#309, #312)
- The About page now links to the developer's X account and explains where to send bug reports and feature requests. (#323)

### Bug Fixes

- **PDF: cover text is no longer cut off.** When a cover line is slightly too wide for the page, the text shrinks just enough to keep the last characters visible. (#268)
- **PDF: table footnotes translate as prose.** Small notes below a table are treated as a paragraph instead of table cells, so their translation appears instead of being clipped. (#273)
- **PDF: figure captions stay complete.** Legends, axis labels, and tick marks are left out of caption text, and lines split by the layout are joined again, so captions no longer lose words. (#288, thanks @kiyoka)
- **PDF: no leftover source text at the column edge.** In two-column pages, a thin strip of the original text that could remain beside a translated block is covered to match the paper colour. (#315, thanks @kiyoka)
- **Captions on course and other custom sites no longer appear twice.** When a site draws its own caption line, the original line is hidden while the translation is shown, and the site's caption settings, links, and language controls keep working. (#293)

### Thanks

- @kiyoka — PDF figure captions and column-edge source cleanup (#288, #315)
- @RateteDev — options page navigation and layout (#295)

### 日本語

- **設定画面を大幅に改善しました。** 設定画面はサイドバー付きの7ページに分かれ、ページごとのアドレスから直接開けます。サイトごとの設定はダイアログから追加でき、モデルのページは翻訳・文字認識（OCR）・保存・エンジンに分かれ、入力欄の翻訳のページには使い方の案内と、オンにする前の確認が付きました。(#295、@RateteDev さんの貢献)
- **ページ翻訳バーを閉じられるようになりました。** ページ上部のバーに × ボタンが付き、ページ翻訳の設定にある「ページ翻訳バーを表示」で再表示できます。バーを隠しても訳文はそのまま残り、すべてのタブで通常の進捗バーと完了バーが非表示になります。モデル未選択やエンジンのエラーなど、確認が必要な案内は × ボタンを出さずに表示されます。(#317)
- **ページの翻訳が速くなりました。** 同じテキストは1回だけ翻訳して共有し、翻訳済みの文は速いキャッシュから返し、先頭が共通するプロンプトは処理を再利用し、画面に見えているブロックを背景の処理より優先します。(#306、#307、#308、#310、#316)
- **翻訳中も OCR 中も操作しやすくなりました。** 翻訳の更新は1本の接続にまとめて小さな単位で届き、OCR はページに処理を譲りながら似た大きさの文字領域をまとめて処理するため、長い文書でもスクロールや操作が止まりにくくなります。(#309、#312)
- 「Sakutto について」に、開発者の X アカウントへのリンクと、不具合報告・ご要望の送り先の案内を追加しました。(#323)
- **PDF: 表紙の文字が欠けなくなりました。** 表紙の行末で文字幅がわずかに超えるときは文字を少し縮め、最後の文字まで表示されます。(#268)
- **PDF: 表の脚注が本文として翻訳されます。** 表の下にある小さな注記を表のセルではなく段落として扱うため、訳文が欠けずに表示されます。(#273)
- **PDF: 図のキャプションが最後まで表示されます。** 凡例・軸ラベル・目盛りをキャプションの文字から外し、レイアウトで分断された行をつなぎ直すため、説明の語が欠けなくなります。(#288、@kiyoka さんの貢献)
- **PDF: 段の端に原文が残りません。** 2段組みのページで、訳文のブロックの横に残ることがあった原文の細い部分を、紙の色に合わせて覆います。(#315、@kiyoka さんの貢献)
- **講座などの独自の字幕を持つページで、字幕が二重に表示されなくなりました。** サイトが独自に字幕を描画しているときは、訳文の表示中に元の字幕行を隠します。サイトの字幕設定・リンク・言語の切り替えはそのまま使えます。(#293)
- 謝辞: このリリースに貢献してくださった @kiyoka さん（#288、#315）、@RateteDev さん（#295）、ありがとうございました。

## [1.13.3] - 2026-12-05

### Bug Fixes

- **YouTube captions keep translating after an ad.** When an ad ends, the translated captions resume from the main video instead of staying in the original language. (#292)

### 日本語

- **YouTube の広告が終わった後も字幕の翻訳が続きます。** 広告が終わると、本編の再生位置に合わせて訳文の表示が再開し、原文のまま止まることがなくなりました。(#292)

## [1.13.2] - 2026-12-05

### Bug Fixes

- **YouTube ads no longer show main-video captions.** While an ad is playing, the caption overlay stays hidden and does not translate or advance the main video's captions. When the ad ends, captions resume from the main video's playhead. (#291)

### 日本語

- **YouTube の広告中に本編の字幕が表示されなくなりました。** 広告の再生中は字幕オーバーレイを表示せず、本編の字幕を翻訳・進行しません。広告が終わると、本編の再生位置に合わせて字幕が再開します。(#291)

## [1.13.1] - 2026-12-05

### Improvements

- **Ollama preset for the local server.** The experimental local server now offers an Ollama preset for the default local address. Sakutto detects Ollama on its standard port and uses its native API, and the settings show the exact `OLLAMA_ORIGINS` value to allow if Ollama rejects the extension. (#289)

### Bug Fixes

- **YouTube captions translate again.** Recent versions could leave captions in the original language. Translations now appear for normal and recorded auto-captions, and a line that cannot be restored no longer stops the following captions. (#290)
- **Overlapping captions keep their words intact.** A mid-word overlap no longer mixes in text from a different caption, and the next caption that starts with the same words keeps its beginning.
- **PDF: small figure labels show their translation.** Labels inside figures that do not fit on one line now use the original width and adjusted line spacing, so their Japanese translation appears instead of staying in the source language. (#285, thanks @kiyoka)
- **PDF: reference titles without quotation marks are translated.** Book titles in references are translated even when they are not quoted, while authors, edition, publisher, year, and DOI stay as they are. (#286, thanks @kiyoka)
- **PDF: section and subsection headings stay separate.** A parent heading and the subsection below it no longer merge into one translated block, so each keeps its own line. (#266, thanks @kiyoka)

### Thanks

- @kiyoka — PDF figure labels, reference titles, and section heading layout (#285, #286, #266)

### 日本語

- **ローカルサーバーに Ollama プリセットを追加しました。** 実験的なローカルサーバーで、既定のローカルアドレス向けの Ollama プリセットを選べます。Sakutto は標準ポートの Ollama を検出して native API を使い、Ollama が拡張機能からの接続を拒否したときは、許可に必要な `OLLAMA_ORIGINS` の値を設定画面に表示します。(#289)
- **YouTube の字幕が再び翻訳されます。** 最近のバージョンでは字幕が原文のまま残ることがありました。通常の自動字幕と録画済みの自動字幕の両方で訳文が表示され、復元できない行があっても後続の字幕は翻訳されます。(#290)
- **重なった字幕の単語が崩れません。** 単語の途中で重なったときに別の字幕のテキストが混ざらず、同じ語で始まる次の字幕は先頭が保たれます。
- **PDF: 図中の小さなラベルの訳文が表示されます。** 1行に収まらない図中のラベルは、元の幅に合わせて行間と文字サイズを調整するため、日本語訳が原文のまま残りません。(#285、@kiyoka さんの貢献)
- **PDF: 引用符のない参考文献の書名も翻訳されます。** 引用符で囲まれていない書名も翻訳され、著者名・版・出版社・年・DOI は原文のまま残ります。(#286、@kiyoka さんの貢献)
- **PDF: 親節と小節の見出しが分かれます。** 親見出しとその直下の小節が一つの訳文にまとまらず、それぞれの行で表示されます。(#266、@kiyoka さんの貢献)
- 謝辞: このリリースに貢献してくださった @kiyoka さん（#285、#286、#266）、ありがとうございました。

## [1.13.0] - 2026-12-04

### Improvements

- **GitHub PDF links now open in the reader.** GitHub `/blob/...pdf` preview URLs are resolved to the raw file before loading, so the PDF opens instead of failing as an HTML page. This uses the existing optional all-sites access; no new install-time permission is requested. (#276)
- **Long selections get a roomier popup.** When a translation is 240 characters or longer and you have not dragged the popup width, it expands up to 44em wide and 640px tall, so long paragraphs need less scrolling. Short translations look the same. (#243, thanks @sabopura)
- **Busy pages translate faster.** Identical strings that are already being translated are shared instead of being sent to the model again, and visible blocks are batched separately from off-screen ones, with off-screen work preempted when you scroll. (#244, #240, thanks @sabopura)
- **Live widgets stop re-translating forever.** Clocks, counters, and other elements that rewrite themselves several times in 15 seconds are treated as live content and left alone until they settle; chat and comment feeds still translate new items. (#242, thanks @sabopura)
- **Narrow windows keep their controls readable.** The page bar wraps instead of clipping, the progress count is a whole number, shortcut names in settings and the compose hint no longer collide or truncate, and the Gmail/Outlook banner keeps its text together. (#250, #251, #253, #248, #247, thanks @sabopura)
- **One site permission at a time.** The popup no longer shows the all-sites prompt while it is asking for mail access, so the panel fits without scrolling. (#252, thanks @sabopura)
- **Dark mode on more pages.** Image translation and shared-folder access follow the system theme. (#249, thanks @sabopura)
- **Deleted site rules stay deleted.** The options page no longer brings back a site rule that was removed while a language migration was being read. (#257)
- **More languages translate completely.** Output budgets and token estimates now follow the target and source language, so Russian, Thai, Telugu, Burmese, and other non-CJK pages stop regenerating or leaving paragraphs in the source language. (#222, thanks @sabopura)
- **Captions keep their context.** Cached translations are keyed by the preceding line, so the same sentence in a different scene gets the translation that fits that scene. (#221, thanks @sabopura)

### Bug Fixes

- **PDF: tables and math keep their layout.** Table backgrounds and rules survive translation, header translations stay inside their cells, centred row-group labels and short prose lines use the width that is actually available, dense math proofs are split into smaller prompts, and numbered equations keep their superscripts and subscripts. (#227, #226, #270, #265, #264, #260, #224, #203, thanks @kiyoka)
- **PDF: references and abstracts read correctly.** Titles keep their quotation marks and punctuation, short author lines are recognized, and the first half of an abstract no longer shrinks. (#233, #225, thanks @kiyoka)
- **PDF: exported text selection lines up.** Selecting or copying text in a translated PDF now follows the visible translated lines instead of collecting at the top-left of the page. (#271, thanks @kiyoka)
- **PDF: hyphenated line endings no longer join columns.** Two-column pages keep their columns apart when a line ends with a hyphen. (#262)
- **Page translation resumes after Back.** Returning to a page with the browser Back button continues the unfinished blocks instead of leaving the bar stuck at "Translated". (#245, thanks @sabopura)
- **Reloading the extension cleans up the page.** Updating or reloading Sakutto while a page is translated removes the old bar, attributes, and listeners, and translating again does not duplicate the UI. (#241, thanks @sabopura)
- **Long translations keep their inline pieces in place.** Code and other untranslated inline pieces no longer jump to the end of a sentence, and paragraphs made of adjacent spans keep their text. (#231, #220, thanks @sabopura)
- **Line-broken text keeps every line.** Bold and linked lines in `<br>`-separated text no longer become empty, and a failed retry no longer leaves the previous translation visible while the new one starts. (#228, #230, thanks @sabopura)
- **Empty pieces fall back to the source.** When part of a paragraph comes back empty, that part now shows its source instead of disappearing. (#229, thanks @sabopura)
- **Nested inline blocks translate once.** Expanded child slots are no longer claimed twice, so "Restore original" removes the translation completely. (#239, thanks @sabopura)
- **Pages with moving iframes keep translating.** Iframes that navigate to another origin no longer stop the scan, and the remaining blocks are sent. (#219, thanks @sabopura)
- **Language detection respects the actual script.** An English paragraph with accents on a page declared as Japanese is translated instead of skipped, and script-share checks no longer misclassify it. (#236, thanks @sabopura)
- **A stopped worker no longer freezes translation.** A heartbeat detects a background worker that stopped responding and lets the page recover instead of staying on "Translating" forever. (#232, thanks @sabopura)
- **Broken model bytes no longer hang the page.** Invalid UTF-8 from the model becomes a replacement character instead of being treated as a lost GPU and retried forever. (#218, thanks @sabopura)
- **YouTube Shorts captions translate.** The Shorts player is detected even when a hidden normal player is still present. (#237, thanks @sabopura)
- **Right-to-left pages keep the popup readable.** The selection popup uses left-to-right layout on RTL pages, while the translated text follows its own language direction. (#238, thanks @sabopura)
- **UI strings are cleaner in every language.** Leftover English and mistranslations in 12 locales are fixed, including list separators and long labels. (#246, thanks @sabopura)

### Libraries

- **npm libraries.** The five `@sakutto/*` libraries (`core`, `models`, `runtime-wllama`, `ocr`, and `pdf`) are now published on npm at the same version as the extension, so other applications can reuse Sakutto's translation, model, OCR, and PDF layout pieces. See the [Libraries section](https://github.com/jammaru/sakutto#libraries) of the README and [npm](https://www.npmjs.com/org/sakutto). The extension remains the main product. (#223, #263, #272)

### Thanks

- @sabopura — selection popup, faster batching, live widgets, UI layout, permissions, dark mode, language budgets, caption context, DOM cleanup, and translation robustness (#243, #244, #240, #242, #250, #251, #253, #248, #247, #252, #249, #222, #221, #245, #241, #231, #220, #228, #230, #229, #239, #219, #236, #232, #218, #237, #238, #246)
- @kiyoka — PDF tables, math, references, abstracts, and exported text selection (#271, #233, #227, #226, #225, #224, #203)

### 日本語

- **GitHub の PDF リンクがリーダーで開くようになりました。** GitHub の `/blob/...pdf` プレビュー URL を取得前に raw ファイルへ解決するため、HTML として失敗せず PDF が開きます。既存の「すべてのサイト」任意許可を使い、インストール時に新しい権限は求めません。(#276)
- **長い選択翻訳のポップアップが広くなりました。** 訳文が240文字以上で、幅をドラッグで指定していないときは、最大幅44em・高さ640pxまで広がり、長い段落でもスクロールが少なくて済みます。短い訳文の見た目は変わりません。(#243、@sabopura さんの貢献)
- **同じ文が多いページの翻訳が速くなりました。** すでに翻訳中の同じ文はモデルへ送らずに共有し、画面内の段落は画面外と分けてまとめ、スクロールすると画面外の処理を後回しにして、画面内を優先します。(#244、#240、@sabopura さんの貢献)
- **毎秒変わる部品で再翻訳が続かなくなりました。** 時計やカウンターなど、15秒以内に3回書き換わる要素は動いている部品として止め、落ち着いてから再開します。チャットやコメントの新しい投稿は今までどおり訳します。(#242、@sabopura さんの貢献)
- **狭い画面でも操作が見やすくなりました。** ページ上部のバーが折り返し、進み具合は整数で表示され、設定のショートカット名・入力中の案内・Gmail と Outlook のバナーが重なったり切れたりしなくなりました。(#250、#251、#253、#248、#247、@sabopura さんの貢献)
- **サイトの許可を1つずつ求めます。** メールへのアクセスを求めている間は「すべてのサイト」の案内を出さないため、ポップアップがスクロールせずに収まります。(#252、@sabopura さんの貢献)
- **画像の翻訳ページとフォルダの許可のページがダークモードに対応しました。** (#249、@sabopura さんの貢献)
- **削除したサイトルールが戻らなくなりました。** 言語の移行を読み込んでいる間に削除したルールを、設定画面が古い内容で復元しなくなりました。(#257)
- **日本語・英語以外の言語でも訳し残しが減りました。** 出力の上限とトークン数の見積もりを訳元・訳先の言語に合わせ、ロシア語・タイ語・テルグ語・ビルマ語などで、生成し直しや原文のまま残る段落がなくなります。(#222、@sabopura さんの貢献)
- **字幕の訳が場面に合うようになりました。** 字幕のキャッシュを直前の行と組にして保存するため、別の場面の同じ文にはその場面に合った訳が返ります。(#221、@sabopura さんの貢献)
- **PDF: 表と数式のレイアウトが保たれます。** 表の背景色と罫線が翻訳後も残り、表の見出しの訳文はセル内に収まり、中央揃えの行ラベルや短い本文行は実際に使える幅で表示されます。数式の多い証明は小さなプロンプトに分け、番号付きの数式は上付き・下付き文字を保ちます。(#227、#226、#270、#265、#264、#260、#224、#203、@kiyoka さんの貢献)
- **PDF: 参考文献と要旨が正しく読めます。** タイトルの引用符と句読点が残り、短い著者行も認識され、要旨の前半だけ訳文が小さくなりません。(#233、#225、@kiyoka さんの貢献)
- **PDF: 書き出した PDF の文字選択位置が合いました。** 訳文を選択・コピーすると、ページ左上に集まらず、表示されている訳文の行に沿って選べます。(#271、@kiyoka さんの貢献)
- **PDF: 行末のハイフンで段がつながりません。** 2段組のページで、左段の行末がハイフンで終わっても右段と結合しません。(#262)
- **「戻る」でページ翻訳が再開します。** 翻訳中にページを離れて戻っても、未訳の部分が続きから訳され、バーが「翻訳しました。」のまま止まりません。(#245、@sabopura さんの貢献)
- **拡張機能の更新・再読み込み後にページがきれいになります。** 古いバーや訳文、属性、リスナーが残らず、もう一度翻訳しても UI が二重になりません。(#241、@sabopura さんの貢献)
- **訳さない部品が文の最後に寄らなくなりました。** `translate="no"` のコードなどが元の位置に残り、要素が空白をはさんで並ぶ段落も空になりません。(#231、#220、@sabopura さんの貢献)
- **改行で分けた本文の各行が残ります。** `<br>` で分けた太字やリンクの行が空にならず、やり直しの途中で失敗した訳が残りません。(#228、#230、@sabopura さんの貢献)
- **空の訳文は原文に戻ります。** 段落の一部の答えが空でも、その部分が消えずに原文が表示されます。(#229、@sabopura さんの貢献)
- **入れ子のインライン要素が二重に訳されません。** 再走査で子要素を二重に拾わず、「原文に戻す」で訳が残りません。(#239、@sabopura さんの貢献)
- **別のサイトへ移る iframe があっても翻訳が止まりません。** 走査が途中で落ちず、見つけた段落は送られます。(#219、@sabopura さんの貢献)
- **言語の判定が実際の文字体系を見るようになりました。** `lang="ja"` のページにあるアクセント付きの英語段落が飛ばされません。(#236、@sabopura さんの貢献)
- **service worker が止まっても翻訳が固まりません。** 生存確認で無応答を検出し、「翻訳中」のまま永久に待たなくなります。(#232、@sabopura さんの貢献)
- **モデルが壊れた1バイトを出してもページが止まりません。** 不正な UTF-8 は置換文字になり、GPU の喪失として読み直しを繰り返しません。(#218、@sabopura さんの貢献)
- **YouTube Shorts の字幕が訳されます。** 非表示の通常プレーヤーが残っていても、Shorts のプレーヤーを優先して拾います。(#237、@sabopura さんの貢献)
- **右から左のページでもポップアップが読みやすくなりました。** ポップアップは左から右の配置になり、訳文は訳先言語の向きに従います。(#238、@sabopura さんの貢献)
- **各言語の表示が整いました。** 12言語に残っていた英語と誤訳を直し、区切り文字や長いラベルも読みやすくしました。(#246、@sabopura さんの貢献)
- **npm ライブラリ。** 5つの `@sakutto/*` ライブラリ（`core`、`models`、`runtime-wllama`、`ocr`、`pdf`）を、拡張機能と同じバージョンで npm に公開しました。ほかのアプリからも、Sakutto の翻訳・モデル・OCR・PDF レイアウトの部品を利用できます。詳しくは README の [Libraries セクション](https://github.com/jammaru/sakutto#libraries)と [npm](https://www.npmjs.com/org/sakutto) をご覧ください。拡張機能が主な製品です。(#223、#263、#272)
- 謝辞: このリリースに貢献してくださった @sabopura さん（#243、#244、#240、#242、#250、#251、#253、#248、#247、#252、#249、#222、#221、#245、#241、#231、#220、#228、#230、#229、#239、#219、#236、#232、#218、#237、#238、#246）、@kiyoka さん（#271、#233、#227、#226、#225、#224、#203）、ありがとうございました。

## [1.12.0] - 2026-12-01

### Improvements

- **Link-heavy pages translate faster.** Empty placeholder tags that carry no text are no longer sent to the model, so pages made mostly of links need fewer output tokens and finish sooner. (#204, thanks @sabopura)
- **Fewer translations are cut off and regenerated.** The output budget now leaves room for placeholder tags and digits, so long lists of links and numbers fit in one pass. (#201, thanks @sabopura)
- **Long pages no longer block the main thread while being scanned.** DOM scans skip work that does not apply, so long articles no longer produce main-thread tasks over 50 ms. (#202, thanks @sabopura)
- **Less CPU work beside WebGPU.** Translation now uses one CPU thread alongside WebGPU, which cuts CPU time sharply for typical translations. (#205, thanks @sabopura)
- **Faster model loading.** The PLaMo tokenizer tables are now built more efficiently, cutting total model load time from about 2.9 s to 2.0 s, and the tokenizer uses less memory. (#213, thanks @sabopura)
- **The model is released after the configured idle time.** Moving between tabs no longer reloads the model and restarts the idle timer, so it unloads as configured after its last use. (#215, thanks @sabopura)

### Bug Fixes

- **PDF: figure labels keep their source width when translated.** (#196, thanks @kiyoka)
- **PDF: reference columns stay separate and titles inside quotation marks are translated.** (#198, thanks @kiyoka)
- **PDF: pseudocode in papers keeps its original typography.** (#199, thanks @kiyoka)
- **PDF: boundary-condition translations no longer clip the start of a line.** (#200, thanks @kiyoka)

### Thanks

- @sabopura — faster link-heavy pages, output budget, DOM scans, CPU threads, tokenizer setup, and idle model release (#204, #201, #202, #205, #213, #215)
- @kiyoka — PDF figure labels, reference columns, pseudocode, and boundary conditions (#196, #198, #199, #200)

### 日本語

- **リンクの多いページの翻訳が速くなりました。** 中身のないプレースホルダータグをモデルに送らなくなり、リンクが多いページでも出力するトークンが減って速く終わります。(#204、@sabopura さんの貢献)
- **訳文が途中で切れて作り直されることが減りました。** 出力の予算にプレースホルダータグと数字の分を確保し、リンクや数字の多い長い文章も1回で収まります。(#201、@sabopura さんの貢献)
- **長いページの走査でメインスレッドが止まらなくなりました。** DOM の走査で不要な処理を省き、長い記事でもメインスレッドのタスクが 50 ms を超えなくなりました。(#202、@sabopura さんの貢献)
- **WebGPU と並べて使う CPU スレッドを1本にしました。** 一般的な翻訳で CPU 時間が大きく減ります。(#205、@sabopura さんの貢献)
- **モデルの読み込みが速くなりました。** PLaMo のトークナイザー表の構築を効率化し、モデル読み込み全体の時間が約2.9秒から約2.0秒に短縮されました。トークナイザーのメモリ使用量も減ります。(#213、@sabopura さんの貢献)
- **設定した待機時間が過ぎるとモデルを解放するようになりました。** タブを移動するたびにモデルを読み込み直して待機時間がリセットされることがなくなり、最後に使ってから設定どおりに解放されます。(#215、@sabopura さんの貢献)
- **PDF: 図のラベルの訳文に原文の幅を確保するようにしました。** (#196、@kiyoka さんの貢献)
- **PDF: 参考文献の段を分離し、引用符内のタイトルも翻訳するようにしました。** (#198、@kiyoka さんの貢献)
- **PDF: 論文の擬似コードを原文の組版のまま表示するようにしました。** (#199、@kiyoka さんの貢献)
- **PDF: 境界条件の訳文で行頭が欠けないようにしました。** (#200、@kiyoka さんの貢献)
- 謝辞: このリリースに貢献してくださった @sabopura さん（#204、#201、#202、#205、#213、#215）、@kiyoka さん（#196、#198、#199、#200）、ありがとうございました。

## [1.11.0] - 2026-11-29

### Features

- **Redesigned extension popup.** The popup is now a compact 340px single column built around one large main button that shows translation progress on the button itself. Keyboard shortcuts fold behind one row and expand on demand. The layout fits every supported language without scrolling, and starting translation no longer reverts on an accidental double-click. (#197, building on the layout work in #185; thanks @sabopura and @RateteDev)

### Bug Fixes

- **PDF: multi-digit chemical subscripts restored.** (#182, thanks @Seyamalam)
- **PDF: keep the prose row when an orphan script line attaches downward.** (#175, thanks @Seyamalam)
- **PDF: figure and table references are no longer misclassified as captions; overlong captions are split.** (#178, thanks @kiyoka)
- **PDF: inline-math line splits, display-math fragment overwrites, and footnote joining fixed.** (#179, thanks @kiyoka)
- **PDF: Easy Japanese pieces joined without a space.** (#108, thanks @KuljeetSinghXDA)
- **Captions: no space beside CJK punctuation when joining cues.** (#104, thanks @KuljeetSinghXDA)
- **PDF: short CJK paragraphs treated as prose without touching layout.** (#105, thanks @KuljeetSinghXDA)

### Docs

- Official site and contributor list updates only; no extension behavior change. (#173, #176, #177, #195)

### Thanks

- @sabopura — popup one-column redesign (#197)
- @RateteDev — popup layout rework (#185)
- @Seyamalam — PDF subscripts and orphan script line (#182, #175)
- @kiyoka — PDF captions and math/footnotes (#178, #179)
- @KuljeetSinghXDA — PDF Easy Japanese spacing and CJK caption/p paragraph fixes (#108, #104, #105)

### 日本語

- **拡張機能のポップアップを再設計しました。** ポップアップは幅340pxの1列にまとまり、大きなメインボタンに翻訳の進捗を表示します。キーボードショートカットは1行に折りたたんで、必要なときに展開できます。すべての対応言語でスクロールせずに収まり、誤ってダブルクリックしても翻訳が元に戻らなくなりました。(#197、#185 のレイアウト実装をもとにしています。@sabopura さんと @RateteDev さんの貢献)
- **PDF: 複数桁の化学式の下付き文字を復元しました。** (#182、@Seyamalam さんの貢献)
- **PDF: 下に続く孤立したスクリプト行がある場合でも本文の行を保持します。** (#175、@Seyamalam さんの貢献)
- **PDF: 図や表への参照をキャプションと誤判定しないようにし、長すぎるキャプションを分割します。** (#178、@kiyoka さんの貢献)
- **PDF: インライン数式の行分割、ディスプレイ数式の断片による上書き、脚注の結合を修正しました。** (#179、@kiyoka さんの貢献)
- **PDF: やさしい日本語の断片をスペースなしでつなぎます。** (#108、@KuljeetSinghXDA さんの貢献)
- **字幕: CJK の句読点の隣でつなぐときにスペースを入れません。** (#104、@KuljeetSinghXDA さんの貢献)
- **PDF: 短い CJK の段落はレイアウトを変えずに本文として扱います。** (#105、@KuljeetSinghXDA さんの貢献)
- 公式サイトとコントリビューター一覧の更新のみで、拡張機能の動作変更はありません。(#173、#176、#177、#195)

- 謝辞: このリリースに貢献してくださった @sabopura さん（#197）、@RateteDev さん（#185）、@Seyamalam さん（#182、#175）、@kiyoka さん（#178、#179）、@KuljeetSinghXDA さん（#108、#104、#105）、ありがとうございました。

## [1.10.1] - 2026-11-26

### Bug Fixes

- **Fixed whole-page translation skipping comments on arca.live.** arca.live stores each comment in a bare `<pre>` element, which Sakutto treated as a code block and left out of page translation (selection translation was not affected). Text-only `<pre>` bodies inside a board's comment area are now translated and keep their line breaks, while real code blocks stay excluded as before. (#172)
- **Better PDF layout for staggered two-column papers and text wrapped around icons.** Two columns whose lines drift out of step with each other are now detected as separate columns, so the translation no longer runs across the gutter or merges neighboring paragraphs. Justified lines with wide word spacing stay in one piece, tight-leading prose is no longer mistaken for inline math, and a paragraph that wraps around a small icon in its top-left corner is translated with the same wrapping, both in the reader and in the downloaded PDF. (#169, for #162, thanks @kiyoka)

### Thanks

- @kiyoka — staggered two-column and icon-wrap PDF layout fix (#169)

### 日本語

- **arca.live のコメントがページ翻訳で訳されない問題を修正しました。** arca.live はコメント本文を単独の `<pre>` 要素に入れており、Sakutto がコードブロックとみなしてページ翻訳の対象から外していました（選択して翻訳は影響を受けていませんでした）。掲示板のコメント欄にある文字だけの `<pre>` は翻訳対象にし、改行も保ちます。本物のコードブロックはこれまでどおり対象外です。(#172)
- **段が互い違いの二段組の論文PDFと、アイコンを回り込む文章のレイアウトを改善しました。** 行の位置が左右でずれている二段組も別々の段として検出するので、訳文が段の間をまたいだり、隣の段落とつながったりしません。単語の間隔が広い両端揃えの行は分割せず、行間の詰まった文章を数式と誤認しないようにしました。左上の小さなアイコンを回り込む段落は、同じ回り込みのまま訳文を表示し、ダウンロードするPDFにも反映します。(#169、#162 への対応。@kiyoka さんの貢献)
- 謝辞: このリリースに貢献してくださった @kiyoka さん（#169）、ありがとうございました。

## [1.10.0] - 2026-11-24

### Features

- **Scanned PDFs are now translated with on-device OCR.** The PDF reader recognizes the text of image-only pages with PP-OCRv6 (ONNX Runtime Web, WebGPU when available, otherwise WASM) and translates it, entirely in your browser. PDFs that already have a text layer are translated directly, as before, and are never held back by OCR: on pages that mix text and images, the text is translated first and decorative images such as logos are skipped. The "recognizing scanned page" message only appears on image-only pages. (#160, building on the OCR work in #154)
- **Download the translated PDF.** A new button saves the translation exactly as it looks in the reader, rendered at high resolution with an invisible text layer so the result stays searchable. The export waits until every page is translated. (#160)
- **The OCR model (about 23 MB) is set up with the translation model.** New installs get it during onboarding, which now shows PLaMo and OCR progress on separate rows. Existing users who already have PLaMo are not sent a download on update; when OCR is first needed, the reader and image translation show an inline "Download OCR model" button with progress, and recognition resumes automatically once it finishes. (#160)
- **Redesigned YouTube caption translation.** On recorded videos, including auto-generated captions, Sakutto now reads the player's timed-text track, translates ahead of playback and shows each sentence in sync with the video, removing the multi-second lag and dropped lines. Sentences are no longer cut mid-word or inside numbers such as `5.5`, short captions stay on screen for at least about 1.2 s, and the original line is shown while a translation is still on its way. Live streams get a two-line original/translation overlay that translates the rolling captions incrementally. Pure sound tags such as `[Music]` are no longer translated. (#147)

### Improvements

- **Page translations no longer make the page jump.** Instead of rewriting a paragraph token by token, which kept pushing the text below it around, page translation now shows each sentence as soon as it is translated and keeps the block's height until the paragraph is done, so the first translated text appears as quickly as before while the layout stays calm. A new "How page translations appear" setting also offers swapping in each paragraph once it is finished, in one short motion, and the previous token-by-token display. Menus and tables still fill in line by line, and with reduced motion enabled, translations fade in without movement. (#159, with thanks to sabopura)
- **Better PDF layout for two-column papers.** Left and right columns are handled separately and translations wrap inside their own column, so they no longer overlap the neighboring column. Headings from the two columns are no longer merged, words like `3D` or `2024年度` are no longer mistaken for headings, figure labels stay inside their figures with the caption placed below as its own block, formula lines are kept as they are instead of being translated, and stray OCR fragments are merged into the previous paragraph or dropped. (#160)
- **Faster-feeling PDF reading.** The page you are looking at is loaded, recognized and translated first, translations appear as they arrive, and OCR results are cached and prefetched. (#160)
- The Japanese UI now writes "PDF" in half-width characters, and the new strings are translated into all 14 locales. (#160)

### Bug Fixes

- On X (x.com), bilingual translations no longer disappear right after a page translation finishes, line breaks and blank lines in logged-in timeline posts are preserved instead of being collapsed into one paragraph, and replies are translated too. (#165, fixes #161 — thanks to ninenine0425-commits for the report)
- Local server: streaming responses framed with CRLF or CR line endings (common on aiohttp/httpx-based OpenAI-compatible servers) now arrive token by token instead of all at once when the stream ends. (#107, closes #106, with thanks to Seyamalam)
- PDFs served with both `filename` and `filename*` in `Content-Disposition` now show the UTF-8 file name, following RFC 6266. (#164, fixes #151 — thanks to Seyamalam for the report)

### Maintenance

- Development dependencies were updated and the Svelte sources reformatted for the new Prettier plugin; no runtime, manifest or permission changes. (#166, follow-up to #163)

### Thanks

- Thank you to everyone who contributed to this release.
- @sabopura — calmer page translation reveal (#159)
- @Seyamalam — local server SSE line-ending fix (#107), and the reports behind #106 and #151
- @ninenine0425-commits — the X timeline bug report (#161)

### 日本語

- **スキャンPDFを端末内OCRで翻訳できるようになりました。** PDFリーダーが画像だけのページの文字を PP-OCRv6（ONNX Runtime Web。WebGPU が使えれば WebGPU、使えなければ WASM）で読み取り、ブラウザー内だけで翻訳します。テキスト層があるPDFは従来どおりそのまま翻訳し、OCRを待たせません。テキストと画像が混在するページではテキストを先に翻訳し、ロゴなどの装飾画像はOCRしません。「スキャンしたページを文字認識しています」の表示は画像だけのページでのみ出ます。(#160、#154 のOCR実装をもとにしています)
- **翻訳後のPDFをダウンロードできるようになりました。** リーダーに表示している訳文を見た目そのまま高解像度でPDFに書き出します。見えないテキスト層を重ねているので検索もできます。書き出しはすべてのページの翻訳完了を待ってから行います。(#160)
- **OCRモデル（約23 MB）を翻訳モデルと一緒にセットアップします。** 新規インストールではオンボーディングで入り、PLaMo とOCRモデルの進捗を別々の行で表示します。すでに PLaMo を入れている方は、アップデートしただけで自動ダウンロードされることはありません。OCRが必要になったとき、リーダーと画像翻訳に「OCRモデルをダウンロード」ボタンが出て、進捗を表示し、完了すると自動で認識を再開します。(#160)
- **YouTube 字幕翻訳を刷新しました。** 録画（自動生成字幕を含む）では、プレイヤーの字幕トラックを読み込んで再生より先に翻訳し、文ごとに動画と同期して表示します。数秒の遅れや字幕の欠落がなくなりました。単語の途中や `5.5` のような数値の中で文を切らず、短い字幕も約 1.2 秒は表示し、訳が間に合わない間は原文を表示します。ライブ配信では、流れる字幕を逐次翻訳し、原文・訳文の2行で表示します。`[Music]` のような効果音タグだけの行は翻訳しません。(#147)
- **ページ翻訳で画面ががたつかなくなりました。** 訳文をトークンごとに書き込んで下の文章を押し下げ続けるのをやめ、訳された文ごとにすぐ表示し、段落が終わるまでブロックの高さを保つようにしました。最初の訳が出る速さは従来と同等のまま、レイアウトが落ち着きます。新しい設定「ページの訳文の出し方」では、段落の訳ができてから短い動きで1回だけ入れ替える方式と、従来どおりできた分から表示する方式も選べます。メニューや表は1行ずつ表示し、視差効果を減らす設定のときは動かさずフェードだけにします。(#159、sabopura さんの貢献)
- **二段組の論文PDFのレイアウトを改善しました。** 左右の段を分けて扱い、訳文を段の中で折り返すので、隣の段に重なりません。左右の見出しがつながらないようにし、`3D` や `2024年度` のような語を見出しと誤認しないようにしました。図の中のラベルは枠内に収め、キャプションは図の下に独立したブロックとして表示します。数式の行は翻訳せずそのまま残し、OCRのちぎれた断片は直前の段落につなげるか削除します。(#160)
- **PDFの体感速度を上げました。** 表示中のページを優先して読み込み・OCR・翻訳し、訳文は届いた順に表示します。OCRの結果はキャッシュし、先読みもします。(#160)
- 日本語UIの「PDF」表記を半角に統一し、追加した文言を14ロケールに翻訳しました。(#160)
- X（x.com）で、ページ翻訳の完了直後に対訳が消えて原文に戻る問題を修正しました。ログイン時のタイムラインの投稿で改行や空行が1段落につながる問題も直し、返信も翻訳されるようになりました。(#165、#161 を解決。ninenine0425-commits さん、報告ありがとうございます)
- ローカルサーバー: CRLF や CR の改行で区切られたストリーミング応答（aiohttp/httpx 系の OpenAI 互換サーバーで一般的）が、ストリーム終了時にまとめてではなく、トークンごとに届くようになりました。(#107、#106 を解決。Seyamalam さんの貢献)
- `Content-Disposition` に `filename` と `filename*` の両方があるPDFで、RFC 6266 に従い UTF-8 のファイル名を表示するようにしました。(#164、#151 を解決。Seyamalam さん、報告ありがとうございます)
- 開発用の依存パッケージを更新し、新しい Prettier プラグインに合わせて Svelte のソースを整形しました。実行時の動作・manifest・権限に変更はありません。(#166、#163 の後継)

- 謝辞: このリリースに貢献してくださった @sabopura さん（#159）、@Seyamalam さん（#107、#106・#151 の報告）、@ninenine0425-commits さん（#161 の報告）、ありがとうございました。

## [1.9.1] - 2026-11-21

- オンボーディングのモデルダウンロード進捗が通知途絶後に止まったままになる不具合を修正 (#149) (#150)
- docs: add kiyoka to contributors (#152)
- docs: use dynamic GitHub release badge in READMEs (#153)
- 16 並列のとき、空いた枠にすぐ次の依頼を入れる (#133)
- Fix all-sites content-script registration race (#155)
- Remove the Brave Shields caption notice (#156)
- 公式PLaMo GGUFの複数リビジョンを検証し、未知版は更新を案内する（#157） (#158)

## [1.9.0] - 2026-11-20

### Features

- A new opt-in setting lets you grant access to all sites with a single choice. While enabled, the selection-translate button and in-page shortcuts work as soon as a page opens, without first activating Sakutto through its icon, the right-click menu, or another shortcut. YouTube subtitle translation, the mail translation banner, always-translate for a site, custom caption sites, and the local server also work without extra per-site permission prompts. Translation remains entirely on your device, and you can turn the setting off at any time to revoke access. Install-time permissions remain minimal and unchanged; with the setting off, Sakutto behaves exactly as before. (#146)

### Improvements

- The popup now explains the all-sites option near the top the first time you open it. On later opens, the hint moves below "Translate text" to keep it out of the way. (#148)

### 日本語

- 新しいオプトイン設定で、すべてのサイトへのアクセスを一度に許可できるようになりました。有効にすると、ページを開いた時点で選択翻訳ボタンとページ内ショートカットが機能します。事前にアイコンをクリックしたり、右クリックメニューや別のショートカットで Sakutto を有効化したりする必要はありません。YouTube の字幕翻訳、メール翻訳バナー、サイトの常時翻訳、カスタム字幕サイト、ローカルサーバーも、サイトごとの追加の権限プロンプトなしで動作します。翻訳は引き続きデバイス上でのみ行われます。設定をオフにすれば、いつでもアクセスを取り消せます。インストール時の権限は従来どおり最小限で変更はなく、設定がオフの場合の動作も従来と同じです。(#146)
- ポップアップを初めて開いたときは、全サイトへのアクセスに関するヒントを上部付近に表示します。2 回目以降は「Translate text」の下に表示されます。(#148)

## [1.8.1] - 2026-11-19

### Improvements

- Long selection translations now scroll inside the popup instead of covering the window. The popup header and Close control stay visible while you read, and short translations behave exactly as before. (#145, closes #144)
- Selection prefetch is faster and lighter on large pages. Small selections that are already translated are no longer re-translated in advance, scanning of large selections is bounded so it cannot stall the page, and the background prefetch that runs before you click the icon is preserved. (#141, with thanks to 4ltena; #142)

### Bug Fixes

- On AMD Vega/GCN graphics, WebGPU translation no longer produces broken output. Sakutto now disables the untested fast decode paths on these GPUs and uses the same safe path as v1.3.0; other GPUs are unaffected. (#140)
- When the WebGPU adapter is unavailable, the status message now suggests fully restarting the browser after driver updates and checking hardware acceleration / chrome://gpu. (#138)
- Unspaced text is no longer rescanned for email addresses. (#135)

### Performance

- Checking content script readiness no longer triggers a page scan, which removes avoidable work on every page. (#136)

### Docs

- The README now shows contributor avatars for Seyamalam, TKY-27, and 4ltena. (#139, #143)

### 日本語

- 選択翻訳ポップアップ: 長文翻訳はポップアップ内でスクロール表示され、ウィンドウを覆わなくなりました。ヘッダーと閉じるボタンは常に表示され、短い翻訳は従来どおりです。(#145、#144 を解決)
- 選択プレフェッチ: 大きなページで高速・軽量化。翻訳済みの短い選択範囲を事前に再翻訳しなくなり、大きな選択範囲の走査は上限付き、アイコンクリック前のバックグラウンド事前翻訳は維持されています。(#141、#142、#141 は 4ltena 氏の貢献)
- AMD Vega/GCN では、未検証の高速デコードパスを無効化し、v1.3.0 と同じ安全なパスを使用。出力が壊れる問題を修正しました。他の GPU への影響はありません。(#140)
- WebGPU アダプターが利用できない場合、ドライバー更新後はブラウザーを完全に再起動すること、ハードウェアアクセラレーションと chrome://gpu を確認するようステータスが案内します。(#138)
- スペースなしテキストのメールアドレス再走査を廃止。(#135)
- コンテンツスクリプト準備確認時にページ走査を行わなくなりました。(#136)
- README にコントリビューター（Seyamalam、TKY-27、4ltena）のアバターを追加しました。(#139、#143)

## [1.8.0] - 2026-11-19

### Improvements

- WebGPU translation now decodes much faster, so long articles finish noticeably sooner. The bundled wllama sizes its k-quant matrix–vector workgroups to fit the row on NVIDIA, takes a greedy-sampling fast path that finds the most likely token with an on-GPU argmax instead of sorting the whole vocabulary for every token, returns a result that is already ready without decoding one extra step, and lets flash attention skip KV tiles that every query row has masked out. On the test page decoding runs about 1.5× faster, a full long-article page drops from 3.9 s to 2.5 s, and average throughput rises from 377 to 572 tok/s. Translation quality is unchanged. (#111)
- The selection translation popup now has a one-click copy button beside its close control. It copies the exact text the popup is showing, line breaks included, so you can copy the finished portion of a streamed translation without waiting for the whole decode. (#129, #132)

### Bug Fixes

- On Brave, models recorded in the shared folder now show their Use and Remove actions in Settings even while the folder permission is still in the prompt state, and the list refreshes once you grant access. Deleting a model in shared-folder mode now removes only Sakutto's browser-side record — the GGUF file stays in the shared folder, and the Settings wording says so. (#130)

### Build

- Stylesheet links in the built HTML entries are now written in one deterministic order, so two package builds from the same source produce identical output and the shipped packages are reproducible. This is a build-level fix and does not change user-facing behavior. (#134)

## [1.7.3] - 2026-11-18

- docs: expand v1.7.2 changelog entries
- fix(captions): bound YouTube empty-track player-response polling (#128)

## [1.7.2] - 2026-11-18

### Bug Fixes

- Local-server translation no longer treats a missing in-browser model as a hard fault after you delete every downloaded model, and the shared-folder grant gate no longer misfires on local-server pages. Options can remove per-site rules. (#126)
- On Brave, YouTube captions can recover when timedtext tokens arrive late or Shields blocks the first fetch: polling keeps looking for a fresh `pot=` URL, document player data is used when needed, and a short notice explains when Shields may be blocking caption data. (#127)

## [1.7.1] - 2026-11-18

### Improvements

- The Settings option for line breaks in typed text, the selection popup, and compose preview is easier to use with OCR or pasted book text. “Blank line between paragraphs” now keeps real blank lines in copied translation text, and “Wider gap” shows break marks on the source field without changing how the translation string is stored. (#125)

### Bug Fixes

- On Edge, the Settings model-storage radio now stays on the shared folder after you reopen the page, even when folder permission is still in the prompt state. (#123)
- When the browser has no shared-folder picker (for example Brave with File System Access API off), Settings and onboarding show a short explanation instead of hiding model storage; Brave users see how to enable the feature flag. When the picker is available, shared-folder storage works like Chrome. (#123)
- Folder permission guidance now matches Edge’s dialog: choose “Ask every time I access” / 「アクセスするたびに確認する」, explained as the same persistent choice as Chrome’s “Allow on every visit” / 「サイトアクセス時は常に許可」 (despite the wording, no further prompts after restart). (#123, #124)

## [1.7.0] - 2026-11-18

### Features

- On Chromium-based browsers, one downloaded model can now be shared by Chrome, Edge, and multiple browser profiles, so you no longer need a separate copy for each one. Opt in during first-run onboarding or later from Settings > Model storage. When you switch, models already stored in the browser are moved into the shared folder rather than duplicated. (#66, #115, #116, #120)

### Improvements

- On Linux Chrome, diagnostics now show a clearer hint when WebGPU is unavailable, making GPU setup problems easier to understand. (#110)
- Firefox onboarding now provides clearer guidance for choosing a model storage folder. (#117)
- Success and error notices when switching model storage are now easier to see in Settings. (#122)

### Bug Fixes

- Downloading no longer stalls when you switch to shared model storage. (#117)
- After a browser restart, your keyboard shortcut can still open the permission tab for the shared folder. If no shortcut is set, Sakutto now shows a clear notice instead of a change link, and the unreliable in-page shortcut fallback has been removed. (#114, #118, #119)
- On Radeon and integrated GPUs, automatic mode no longer drops to the CPU immediately. Sakutto now retries WebGPU after a quiet GPU probe and uses clearer labels when it does fall back to the CPU. (#121)

## [1.6.3] - 2026-11-17

### Features

- Settings now has a Line breaks in the translation option for the typed-text page, the selection popup, and the compose preview. Do not add breaks is the default and produces the same joined output as before. Break between paragraphs keeps a line break at each paragraph boundary, Blank line between paragraphs adds an empty line, and Wider gap between paragraphs uses wider spacing. Breaks that OCR or pasted text left in the middle of a sentence move to the end of that sentence instead of cutting it. Page and PDF translation are unchanged. (#102)

### Bug Fixes

- Gmail and other mail bodies that use `<br>` line breaks instead of `<p>` paragraphs now keep their line and paragraph layout after translation. The translation is fitted back onto the message's existing lines, so blank lines, label lines, greetings, and signatures stay in place instead of collapsing into one block. The body is translated as one segment, and scanning the page does not split or change the message markup. (#103)

### Maintenance

- Updated three minor npm development dependencies in the npm-minor group (#99).
- Updated the TypeScript development dependency from 5.9.3 to 6.0.3 (#46).
- These updates are developer-only and do not change user-facing behavior.

## [1.6.2] - 2026-11-16

### Bug Fixes

- Gmail and Outlook message translate banners no longer appear twice or flicker after you reload the extension, restart the browser, or open several Gmail tabs at once (#101).
- In list or table cells with extra wrapping markup (for example `li > div > p`), inline identifiers such as version numbers are no longer sent to the model and rewritten (#94, thanks @Seyamalam).

## [1.6.1] - 2026-11-16

### Bug Fixes

- Gmail and Outlook message banners no longer ask for install-time host access (#98). The first time you use them, open the Sakutto popup on Gmail or Outlook and allow access once, the same way YouTube subtitles work; after that the banner appears automatically. The banner scripts run only on the mail sites you allow and are removed if you revoke access. Install-time permissions are back to the same set as 1.5.1.

## [1.6.0] - 2026-11-16

### Permissions

- The extension now asks at install for access to Gmail (mail.google.com) and Outlook on the web (outlook.live.com, outlook.office.com, outlook.office365.com, outlook.cloud.microsoft) so the mail translate banner can appear without opening the popup. Existing users may be asked to approve this on update. No other sites are added.

### Features

- Gmail messages get a Sakutto banner above the body when the message is written in a language other than the target (#88). It identifies the source language, translates only that message after a click, toggles back with Show original, and can be closed per message. Each expanded message in a thread has its own banner, and the setting can turn the feature off. The model loads only when Translate is clicked.
- After translating a Gmail message, the bar shows a Gmail-style "Translated" state with Show original / Show translation using the cached translation (#92). A gear menu offers Translate <language>, Always translate <language>, and Never translate <language> (mutually exclusive auto/never lists). The options page has a section to review and clear those lists.
- Outlook on the web gets the same per-message translate banner as Gmail (#96). It works on outlook.live.com, outlook.office.com, outlook.office365.com, and outlook.cloud.microsoft. The banner appears automatically when a message is in a language other than the target, and nothing is translated until Translate is clicked. It shares the Gmail auto/never language lists and the existing message-banner setting.
- While a Gmail or Outlook message is being translated, the banner shows progress as a percentage and replaces paragraphs as soon as each one is translated (#96).

### Bug Fixes

- On pages declared Japanese (e.g. Steam discussions in the Japanese UI), English posts that contain a Japanese quote label are now translated (#91). Language is detected on each block's own text, and kanji-only labels on Japanese pages are no longer sent for translation, so Japanese pages send far fewer blocks.
- Superscripts and subscripts are no longer lost in translations (#95). In the PDF reader, raised/lowered characters such as CH₄, 10³, m³, x², H₂O and reference markers stay in the translation as superscript/subscript instead of disappearing or turning into a wrong number like 103; on web pages `<sub>`/`<sup>` content is kept.
- Subscripts and superscripts that publishers mark up with styled spans (such as NLM sub/sup classes or vertical-align) are kept in full-page web translations, and an empty or dropped slot falls back to the original text (#97).

## [1.5.1] - 2026-11-14

### Bug Fixes

- WebGPU startup no longer hangs forever on some GPUs and drivers (for example Linux Wayland with NVIDIA). If the GPU does not respond in time, Sakutto falls back to the CPU automatically and says so. The popup no longer keeps showing "waiting for the model" after you switch between CPU and WebGPU when translation is already working. (#85)

## [1.5.0] - 2026-11-13

### Features

- When a PDF is open in the browser, the popup and right-click menu offer Translate this PDF. Sakutto fetches the file the tab is showing, opens it in its own reader tab, and translates each page in order starting from the first, including multi-column body text, figure captions, tables, lists, and rotated pages, with layout-aware placement so translations stay in the boxes their source text occupied. (#75)
- Settings has a slider for in-page translation popup text size (80–200%, default 100%) for hover tips, the selection popup, status toasts, and the typed-text preview; open tabs pick it up live. The selection popup can be widened or narrowed by dragging the left or right edge (minimum width 14em), double-clicking either edge returns automatic width, and arrow keys nudge the width when a handle is focused. (#81)
- Add Easy Japanese (やさしい日本語, `ja-easy`) as a PLaMo-only target language, so a page already in Japanese can still be translated into simpler Japanese. Chrome's built-in translator is not used for this target. (#79)

### Improvements

- Model download now verifies the pinned SHA-256 digest while bytes are still streaming in, using a background worker, so finishing setup after a large download is much faster and the progress bar shows verifying separately from downloading. (#78)

## [1.4.1] - 2026-11-13

### Bug Fixes

- Hidden characters in page text no longer break translation or fill the page with junk. Regional flag emoji now get enough space. If a translation is cut off because it ran out of room, Sakutto keeps the original text instead of showing a half-finished sentence. (#74)
- On Firefox, choosing Local server in Settings now switches the engine. If the browser does not grant access to that address, a message appears and Built-in stays selected. (#76)

## [1.4.0] - 2026-11-12

### Features

- Translate captions on YouTube (including live) and X while the video plays, on your device. A translated overlay sits on the player. Hover the player to show a Hide original caption button. Settings has a caption size slider, and you can press and hold a translated caption to drag it; YouTube and X remember their own spots, and Reset position puts them back. Auto-generated Japanese captions are translated to English. The setting is off until you turn it on in Settings or the popup. You can add other caption sites in Settings. (#69)

### Bug Fixes

- Translated captions no longer stay on screen through silence. After about 4 seconds of real silence the translation clears and the original captions come back. Short gaps still bridge. (#71)
- On a Mac, the default shortcuts are now Option+A, Option+B, Option+S, and Option+T. After an update, a command Chrome never assigned uses that default on web pages, without opening Chrome's shortcut page. A key you cleared in Chrome's editor stays off. You can still change shortcuts at chrome://extensions/shortcuts. A Chrome-assigned shortcut still translates the page even from a text field. If the default was never assigned, the keydown still reaches the field, including a textarea, and Sakutto leaves it unprevented so Option+letter can type. The in-page default does not run on chrome:// pages or in the PDF viewer. (#72)

## [1.3.0] - 2026-11-11

### Features

- Experimental: from Settings, you can send translation to a local OpenAI-compatible server on this computer, such as an MLX server on a Mac or LM Studio. Only PLaMo models are supported. The built-in engine stays the default. Accuracy is not guaranteed. (#60)

### Bug Fixes

- On some GPUs, if GPU translation output becomes garbled, Sakutto now detects it and redoes that part on the CPU instead of showing broken text. (#63)
- Switching models now drops the previous one, so translation uses the model you just chose. (#64)
- The model you selected is now saved, so the choice is still there after a restart. (#62)

## [1.2.1] - 2026-11-10

### Improvements

- After this update, per-site language overrides are reset once, and the global target language becomes the default on every site. You can set a language for one site again from the options site list. Changing the language in the popup now changes the global setting. (#58)

### Bug Fixes

- The target language no longer resets to English on each site when you had chosen another language globally, such as Japanese. (#58)
- The model you selected, such as High accuracy, is remembered after a restart. If Standard had been deleted, the selection was forgotten and translation often did not start. (#58)

## [1.2.0] - 2026-11-10

### Features

- Translate the text you are typing, on the device. Focus a message box and press Alt+T (Option+T on a Mac), click the あA button next to the field, or use the right-click menu. A live preview bar appears above the field; keep typing and it updates. Press the same shortcut again, or Ctrl+Enter (⌘+Enter on a Mac), to replace the draft; Restore original puts the previous text back. You can drag the bar, park it below the field, or move it to the bottom-right of the window. The preview has a language picker, and settings can skip the preview so one shortcut press translates and replaces. Japanese drafts go to English (or to your saved page-translation target if that is not Japanese); other drafts use that target until you pick another language. Password fields, card numbers, and sites set to never translate are left alone. You can hide the あA button. (#42)

### Improvements

- The repository now has a Firefox build target for desktop Firefox 153 and later. It is not listed on Firefox Add-ons in this GitHub release. (#50, #54, #55)

### Bug Fixes

- Page translation no longer stops partway after a download or a cancelled "leave this site?" prompt. When the tab is hidden, work already in progress is kept instead of being thrown away and redone. (#31)
- On AMD and Intel GPUs, WebGPU failures now fall back to CPU more reliably, and a correctness check disables a bad GPU setup instead of producing garbage text. This does not mean AMD Radeon WebGPU now works. (#49)
- A shortcut you clear on Chrome's shortcut page now stays off. Fresh installs still get Alt+A, Alt+B, Alt+S, and Alt+T. If you had already left a shortcut unassigned in Chrome before this update, the in-page default may still work until Chrome assigns a key or you turn that command off in Sakutto. (#52)

### Contributors

- Thanks to @sabopura for fixing translation that stopped partway, and for stopping wasted recomputation when the tab is hidden. (#31)

## [1.1.0] - 2026-11-09

### Features

- Faster GPU page translation — on a long, text-heavy web page translated with the GPU (WebGPU), the whole page finished about 3.7 times faster (14.6 seconds → 4.0 seconds), and the first translated paragraph appeared about 1.6 times sooner (0.5 seconds → 0.3 seconds). These numbers are from the project's long-article benchmark. They do not describe CPU translation. Times vary by page and by computer. (#27)
- The extension's screens are now available in 14 languages: English, Japanese, Korean, Simplified Chinese, Traditional Chinese, Spanish, Brazilian Portuguese, French, German, Italian, Russian, Vietnamese, Thai, and Indonesian. Anyone can contribute translations. (#30)
- Keyboard shortcuts can now be changed from Sakutto's own screens. (#32)

### Contributors

- Thanks to @sabopura for making GPU page translation faster. (#27)

## [1.0.2] - 2026-11-08

### Features

- Faster GPU page translation — the first translated paragraph appears sooner, and long pages finish faster. On the project's long-article WebGPU benchmark, the first paragraph appeared in about 0.5 seconds instead of 1.1, and the full page finished in about 14.6 seconds instead of 21.6. CPU translation is unchanged. (#25)

### Improvements

- The GitHub repository now has a Sponsor button and a Support section. Sakutto stays free and open source, with no ads or paid features. (#24)

## [1.0.1] - 2026-11-08

### Features

- Larger glossaries — each stored list (global or per site) now keeps up to 5,000 terms, up from 1,000. A translate run can carry the merged lists up to 10,000. Only terms that appear in the current text go into the model prompt. A user asked for a much larger glossary, and that seemed reasonable. (#23)
- Longer typed-text translation — paste up to 100,000 characters at once, up from 20,000. Long text is still split for the model. Surrounding page context stays at 20,000 characters. (#23)
- Faster GPU page translation — two paragraphs decode at once, each with its own cache, so long pages no longer slow down after paired paragraphs. The translated text is unchanged. CPU translation is untouched. (#22)

### Improvements

- Keyboard hints show Mac keys next to the Windows ones — Option+A, Option+B, and Option+S beside Alt+A/B/S, and ⌘+Enter beside Ctrl+Enter.
- Chrome Web Store listing matches the packaged locales — the name is "Sakutto - Local AI translation" (Japanese: "Sakutto - ローカルAI翻訳"). The short summary no longer repeats "Built with PLaMo"; that credit stays in the detailed description. (#17, #18)
- Clearer privacy policy for readers, in English and Japanese — translation runs on your device, there is no account, advertising, or analytics, and the only file the extension downloads is the model. (#21)

### Bug Fixes

- Text typed into a search box, message box, or form is no longer treated as page copy, including inputs wrapped in custom elements. Closed shadow roots stay out of reach. (#19, #20)
- A run of dots or asterisks in ordinary page text is no longer treated as a hidden password — only a real password field is masked that way. (#20)
- The on-page translation overlay is isolated from the host page, so a site script cannot read it, rewrite it, or turn on "always translate this site" for you.
- Model download remains the only network use — no page text, no credentials — and extension pages do not load remote scripts, styles, or fonts. The model file is kept only when its hash matches the pin. These surfaces are checked in tests. (#20)

## [1.0.0] - 2026-11-06

- No commits since the previous release.

## [0.1.1] - 2026-11-06

- Initial public source release
- Rename the public product to Sakutto.
- Format the store zip example after the package rename.
- Redraw the Sakutto mark as a folded strip.
- Ignore local video renders.
- Restore onboarding after the pinned GGUF commits moved.
- Add Chrome Web Store listing copy and review notes (#3)
- Show a selection icon that translates the highlight immediately (#5)
- Add a manual Chrome Web Store upload workflow. (#4)
- Keep long pages moving while PLaMo translates
- Keep translated text readable and translate whole pages
- Translate pages with PLaMo only, with no 簡易訳 badge or Chrome draft (#8)
- Add a durable page-translation speed bench with headline numbers (#9)
- Fix ranking-table layout collapse and pack short blocks into one request (#10)
- Make whole-page PLaMo translation continuous: one prompt per paragraph, headline first, held tok/s, WebGPU fallback detection (#11)
- Describe PLaMo license terms in onboarding and record consent honestly (#12)
- Serve bundled licences as UTF-8, cover special page prose, add typed translation, clarify licence onboarding (#13)
- Hide start controls until PLaMo can answer, and compare typed text side by side (#14)
- Drop the typed page's outer card and separate the panes with rules
- Keep the local launch-video renders out of git and the linter
