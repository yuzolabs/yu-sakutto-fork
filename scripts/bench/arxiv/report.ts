import { readFile } from 'node:fs/promises';
import type { ExportedPdfLinks, Kind, Run } from './model.ts';

// Page metrics have their own units. Each block-level finding is one observation.
const symptoms = {
  'cross-column-cover': { label: '隣の段まで覆う描画', unit: '回', metric: 'crossColumnCovers' },
  'uncovered-source': {
    label: '描画が横幅を覆い切れない原文行',
    unit: '行',
    metric: 'uncoveredSourceLines',
  },
  'undercovered-prose': {
    label: '描画が高さを覆い切れない本文',
    unit: 'ブロック',
    metric: 'underCoveredProse',
  },
  'overlap-pairs': { label: '描画の重なり候補', unit: 'ペア', metric: 'overlapPairs' },
  'prose-overflow': { label: '枠に収まらず描画されない本文など', unit: 'ブロック' },
  'label-overflow': { label: '枠に収まらず描画されないラベル・表セル', unit: 'ブロック' },
  'equation-prose-leak': { label: '本文に混じった数式断片の候補', unit: 'ブロック' },
  'ref-cross-column': { label: '左右の段をまたぐ参考文献の候補', unit: 'ブロック' },
  'caption-misclassified-long': { label: '図表の説明として扱われた長文', unit: 'ブロック' },
  'failure-risk-heavy-block': { label: '長文または数式の多いブロック', unit: 'ブロック' },
  'low-prose-coverage': { label: '本文の描画率が低いページ', unit: 'ページ' },
  'tiny-font-shrink': { label: '極小の文字を含むページ', unit: 'ページ' },
  'parse-error': { label: 'ページの検査失敗', unit: 'ページ' },
  'paper-error': { label: '論文の検査失敗', unit: '本' },
} as const satisfies Record<
  Kind | 'undercovered-prose' | 'paper-error',
  { label: string; unit: string; metric?: string }
>;
type Category = keyof typeof symptoms;
const categories = Object.keys(symptoms) as Category[];
const number = (value: number) => value.toLocaleString('ja-JP');

type Row = {
  id: string;
  title: string;
  subject: string;
  page: number | null;
  kind: Category;
  count: number;
  role: string;
  detail: string;
  snippet: string;
  hash: string | null;
  exportedPdf?: ExportedPdfLinks;
};
type ServeConfig = { token: string; versions: string[] };

export function findingsOf(run: Run): Row[] {
  const rows: Row[] = [];
  for (const { id, title, category: subject, pages, error, hash, exportedPdf } of run.papers) {
    const info = { id, title, subject, hash, ...(exportedPdf ? { exportedPdf } : {}) };
    if (error)
      rows.push({
        ...info,
        page: null,
        kind: 'paper-error',
        count: 0,
        role: 'paper',
        detail: error,
        snippet: '',
      });
    for (const page of pages) {
      if ('error' in page) {
        rows.push({
          ...info,
          page: page.page,
          kind: 'parse-error',
          count: 0,
          role: 'page',
          detail: page.error,
          snippet: '',
        });
      } else {
        for (const finding of page.findings) {
          const base = { ...info, page: page.page, ...finding, snippet: finding.snippet ?? '' };
          const kinds: Category[] =
            finding.kind === 'uncovered-source'
              ? ['uncovered-source', 'undercovered-prose']
              : [finding.kind];
          for (const kind of kinds) {
            const symptom = symptoms[kind];
            const count = 'metric' in symptom ? page.metrics[symptom.metric] : 1;
            if (count > 0) rows.push({ ...base, kind, count });
          }
        }
      }
    }
  }
  return rows;
}

const escaped = (value: unknown): string =>
  String(value).replace(
    /[&<>"']/gu,
    (character) =>
      ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;',
      })[character] ?? character,
  );
const embedded = (value: unknown): string => JSON.stringify(value).replace(/</gu, '\\u003c');

function revision(run: Run['sakutto']): string {
  return [
    run.version,
    run.branch ? `ブランチ ${run.branch}` : null,
    run.tag ?? (run.branch === undefined ? 'ブランチ名未記録' : null),
    run.commit.slice(0, 7),
    run.dirty ? '未コミット変更あり' : null,
  ]
    .filter(Boolean)
    .join(' · ');
}

function conditions(run: Run, label: string): string {
  const values = {
    '検査日時 (JST)': new Intl.DateTimeFormat('ja-JP', {
      dateStyle: 'medium',
      timeStyle: 'long',
      timeZone: 'Asia/Tokyo',
    }).format(new Date(run.timestamp)),
    Sakutto: JSON.stringify(run.sakutto),
    検査ツール: JSON.stringify(run.harness),
    実行環境: JSON.stringify(run.environment),
    検査範囲: JSON.stringify(run.selection),
    'しきい値・訳文・測定': JSON.stringify(run.rules),
    翻訳エンジン: run.translator ? JSON.stringify(run.translator) : 'stub',
    拡張ビルド: run.build ? JSON.stringify(run.build) : '—',
    ブラウザ再検査: run.browser ? JSON.stringify(run.browser) : '—',
  };
  return `<details><summary>${escaped(label)} · ${escaped(revision(run.sakutto))}</summary><dl>${Object.entries(
    values,
  )
    .map(([key, value]) => `<dt>${escaped(key)}</dt><dd>${escaped(value)}</dd>`)
    .join('')}</dl></details>`;
}

export async function renderReport(run: Run, serve?: ServeConfig): Promise<string> {
  const rows = findingsOf(run);
  const edgeRule =
    run.rules.sourceEdgeTolerancePt === undefined
      ? '原文行の左右に余白を確保できない場合も検出します（旧ルール）。'
      : `原文行は、左端または右端が塗りつぶし範囲から ${number(run.rules.sourceEdgeTolerancePt)} pt を超えて出たときに 1 行と数えます。`;
  const subjects = [...new Set(run.papers.map((paper) => paper.category))].sort();
  const counts = new Map<string, Map<string, Row[]>>();
  for (const row of rows) {
    const subject = counts.get(row.subject) ?? new Map<string, Row[]>();
    const kind = subject.get(row.kind) ?? [];
    kind.push(row);
    subject.set(row.kind, kind);
    counts.set(row.subject, subject);
  }
  const pages = run.papers.reduce((acc, paper) => acc + paper.pages.length, 0);
  const pdfCount = run.papers.filter((paper) => paper.numPages !== null).length;
  const observed = (entries: Row[]) => entries.reduce((sum, row) => sum + row.count, 0);
  const total = observed(rows);
  const failedPages = rows.filter((row) => row.kind === 'parse-error').length;
  const failedPapers = run.papers.filter(
    (paper) => paper.error || paper.pages.some((page) => 'error' in page),
  ).length;
  const table = (head: string[], body: string): string =>
    `<div class="table-wrap"><table><thead><tr>${head.map((label) => `<th scope="col">${escaped(label)}</th>`).join('')}</tr></thead><tbody>${body}</tbody></table></div>`;
  const summary = categories
    .map((kind) => {
      const matching = subjects.flatMap((subject) => counts.get(subject)?.get(kind) ?? []);
      const symptom = symptoms[kind];
      const error = kind === 'paper-error' || kind === 'parse-error';
      return `<tr><th scope="row">${symptom.label}</th><td>${number(error ? matching.length : observed(matching))} ${symptom.unit}</td><td>${number(new Set(matching.map((row) => row.id)).size)} 本</td><td>${number(new Set(matching.filter((row) => row.page !== null).map((row) => `${row.id}/${row.page}`)).size)} ページ</td></tr>`;
    })
    .join('');
  const heatmap = subjects
    .map((subject) => {
      const size = run.papers.filter((paper) => paper.category === subject).length;
      const cells = categories.map((category) => {
        const matching = counts.get(subject)?.get(category) ?? [];
        const affected = new Set(matching.map((row) => row.id)).size;
        const rate = affected / size;
        const quantity =
          category === 'paper-error' || category === 'parse-error'
            ? matching.length
            : observed(matching);
        return `<td style="--heat:${(rate * 0.5).toFixed(3)}" title="${affected} / ${size} 本"><button data-subject="${escaped(subject)}" data-kind="${category}">${number(quantity)} ${symptoms[category].unit}<small>${Math.round(rate * 100)}%</small></button></td>`;
      });
      return `<tr><th scope="row">${escaped(subject)}</th><td>${size}</td>${cells.join('')}</tr>`;
    })
    .join('');
  const browserScript = await readFile(new URL('./report-client.js', import.meta.url), 'utf8');
  const suggestedTag = run.sakutto.tag ?? '';
  const knownTags = serve?.versions ?? (suggestedTag ? [suggestedTag] : []);
  const selectedTag = knownTags.includes(suggestedTag) ? suggestedTag : (knownTags[0] ?? '');
  const tagOptions = knownTags
    .map(
      (tag) =>
        `<option value="${escaped(tag)}"${tag === selectedTag ? ' selected' : ''}>${escaped(tag)}</option>`,
    )
    .join('');
  const versionControl = serve
    ? `<select id="version" required>${tagOptions}</select>`
    : `<input id="version" value="${escaped(selectedTag)}" placeholder="v1.10.1" list="versions" pattern="v?[0-9]+\\.[0-9]+\\.[0-9]+" required><datalist id="versions">${tagOptions}</datalist>`;

  const modeSubtitle =
    run.translator?.mode === 'local-server'
      ? `実モデル翻訳（${run.translator.model ?? 'local-server'}）によるレイアウト検査`
      : '日本語スタブ翻訳によるレイアウト検査';
  const exportedRows = run.papers
    .filter(
      (paper) =>
        paper.exportedPdf?.after ||
        paper.exportedPdf?.before ||
        paper.exportedPdf?.afterPng ||
        paper.exportedPdf?.beforePng,
    )
    .map((paper) => {
      const links = [
        paper.exportedPdf?.before
          ? `<a href="${escaped(paper.exportedPdf.before)}" target="_blank" rel="noopener">修正前 PDF</a>`
          : null,
        paper.exportedPdf?.after
          ? `<a href="${escaped(paper.exportedPdf.after)}" target="_blank" rel="noopener">修正後 PDF</a>`
          : null,
        paper.exportedPdf?.beforePng
          ? `<a href="${escaped(paper.exportedPdf.beforePng)}" target="_blank" rel="noopener">修正前 PNG</a>`
          : null,
        paper.exportedPdf?.afterPng
          ? `<a href="${escaped(paper.exportedPdf.afterPng)}" target="_blank" rel="noopener">修正後 PNG</a>`
          : null,
      ]
        .filter(Boolean)
        .join(' · ');
      return `<tr><td>${escaped(paper.id)}</td><td>${escaped(paper.category)}</td><td>${escaped(paper.title)}</td><td>${links}</td></tr>`;
    })
    .join('');
  const diffPageCount = run.papers.reduce(
    (sum, paper) =>
      sum +
      (paper.exportedPdf?.pages?.filter((entry) => entry.beforePng && entry.afterPng).length ?? 0),
    0,
  );
  const diffGalleryLink = diffPageCount
    ? `<p><a href="./diff.html"><strong>修正前後の画像比較ページを開く（Before / After 並列表示・${number(diffPageCount)} ページ）</strong></a></p>`
    : '';
  const hasExportedPdfFile = run.papers.some(
    (paper) => paper.exportedPdf?.before || paper.exportedPdf?.after,
  );
  const exportLabel = hasExportedPdfFile ? '翻訳済み出力' : '比較画像（PNG）';
  const exportSection = exportedRows
    ? `<section id="exports"><h2>出力した${exportLabel}</h2>${diffGalleryLink}${table(['論文 ID', '分野', 'タイトル', exportLabel], exportedRows)}</section>`
    : '';

  return `<!doctype html>
<html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>arXiv PDF 回帰検査</title>
<style>
:root{font:15px/1.6 system-ui,sans-serif;color:#162638;background:#f1f4f7;--accent:#145852;--border:#dae3e9}*{box-sizing:border-box}body{max-width:1440px;margin:auto;padding:28px clamp(14px,4vw,60px) 64px}header{background:#13372f;border-radius:16px;padding:28px;color:#f1fbf7}h1,h2{line-height:1.2;margin:0 0 14px}h1{font-size:clamp(1.65rem,4vw,2.6rem)}header p{margin:4px 0;color:#d4eae1}section{background:white;border:1px solid var(--border);border-radius:12px;padding:21px;margin-top:18px}p{margin:.4em 0 .9em}.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(155px,1fr));gap:12px;margin:18px 0}.card{padding:13px;border:1px solid var(--border);border-radius:8px}.card strong{display:block;font-size:1.65rem;font-variant-numeric:tabular-nums}details{margin-top:8px}summary,button{cursor:pointer}dl{display:grid;grid-template-columns:minmax(7rem,12rem) 1fr;gap:.2rem .8rem}dt{font-weight:600}dd{margin:0;overflow-wrap:anywhere}.table-wrap{overflow:auto}table{border-collapse:collapse;width:100%;font-variant-numeric:tabular-nums}th,td{border-bottom:1px solid var(--border);padding:.45rem .6rem;text-align:left}thead th{background:#eaf1f3;white-space:nowrap}td[style]{background:rgb(23 142 122 / var(--heat))}td small{display:block}.worse{color:#992c28}button,input,select{font:inherit;color:inherit;border:1px solid #8fa6b1;border-radius:6px;padding:.32rem .55rem;background:white}button:disabled{opacity:.6;cursor:default}button[data-subject]{padding:0;border:0;background:transparent}a{color:var(--accent)}.controls{display:flex;gap:.65rem;flex-wrap:wrap;align-items:center;margin:.5rem 0}#detail td{overflow-wrap:anywhere}pre{white-space:pre-wrap;overflow-wrap:anywhere;background:#eff3f6;padding:10px}dialog{width:min(92vw,46rem);border:1px solid var(--border);border-radius:12px;padding:22px}dialog::backdrop{background:#17272999}img{max-width:100%}
</style></head><body>
<header><h1>arXiv PDF 回帰検査</h1><p>検査したコード · Sakutto ${escaped(revision(run.sakutto))}</p><p>${escaped(modeSubtitle)}</p></header>
<div class="cards"><div class="card">読み込んだ論文 PDF<strong>${number(pdfCount)} 本</strong></div><div class="card">不具合らしい現象（延べ）<strong>${number(total)} 件</strong></div></div>
<p>1 ペア・1 行・1 ブロック・段をまたぐ描画 1 回をそれぞれ 1 件と数えます。ページ全体のしきい値は、該当ページにつき指標ごとに 1 件です。同じ場所で複数の指標に該当すると、それぞれ加算します。${escaped(edgeRule)}</p>
<nav><a href="#details">該当ページを見る</a> · <a href="#summary">症状別の内訳</a>${exportedRows ? ` · <a href="#exports">${exportLabel}</a>` : ''}${diffPageCount ? ` · <a href="./diff.html">Before / After 比較（${number(diffPageCount)} ページ）</a>` : ''} · <a href="#conditions">検査条件</a></nav>
${exportSection}
<section id="manual"><h2>開発中の拡張で再現を確認する</h2><ol><li>上記のコード（未コミット変更を含む場合は同じ作業ツリー）で <code>pnpm build</code> を実行します。</li><li>Chrome の <code>chrome://extensions</code> でデベロッパー モードを有効にし、「パッケージ化されていない拡張機能を読み込む」で <code>.output/chrome-mv3</code> を選びます。再ビルド後は拡張を再読み込みします。</li><li>同じ作業ツリーで <code>pnpm bench:pdf:arxiv</code> を実行し、拡張を読み込んだ Chrome でこの HTML を開きます。</li><li>一覧のページリンクを開き、Sakutto の「この PDF を翻訳」を選びます。翻訳リーダーで同じページまで移動し、検出された箇所の表示を確認します。</li>
<li>目視で問題の箇所が分かりにくい場合は、翻訳リーダーに表示された該当ページ全体のスクリーンショットを、ダッシュボードの該当行（論文 ID・ページ番号・検出内容）と一緒にコーディングエージェントのチャットに貼り付けてください。<p>依頼例「ダッシュボードの各指摘がこの画像のどこに対応するか、赤い印と番号で示してください。各番号について、何が問題なのか、画像でもその症状が確認できるかを説明してください。」</p></li></ol></section>
<section id="summary"><h2>症状別の内訳</h2><p>検査失敗は延べ件数の集計から除きます。</p>${table(['検出した現象', '今回の検出量', '該当 PDF', '該当ページ'], summary)}</section>
<section id="details"><h2>該当ページを見る</h2><div class="controls"><label>分野 <select id="subject"><option value="">全分野</option>${subjects.map((value) => `<option>${escaped(value)}</option>`).join('')}</select></label><label>カテゴリ <select id="kind"><option value="">すべて</option>${categories.map((value) => `<option value="${value}">${symptoms[value].label}</option>`).join('')}</select></label><label>検索 <input id="query" type="search" placeholder="論文 ID・タイトル・抜粋"></label></div>
<div class="controls"><button id="previous" type="button">前へ</button><button id="next" type="button">次へ</button><span id="range" aria-live="polite"></span></div>
<div class="table-wrap"><table id="detail"><thead><tr><th><button data-sort="id">論文 / ページ</button></th><th><button data-sort="subject">分野</button></th><th><button data-sort="kind">カテゴリ</button></th><th>詳細</th><th>リリース版の再検査</th></tr></thead><tbody></tbody></table></div></section>
<section><details><summary>分野別の傾向</summary><p>検出量と、その分野の対象論文に占める該当論文の割合</p>${table(['分野', '論文数', ...categories.map((kind) => symptoms[kind].label)], heatmap)}</details></section>
<section id="conditions"><h2>検査条件</h2><p>対象 ${number(run.papers.length)} / ${number(run.selection.corpusSize)} 本 · 検査成功 ${number(run.papers.length - failedPapers)} 本 · 成功 / 試行 ${number(pages - failedPages)} / ${number(pages)} ページ · 検査失敗 ${number(failedPapers)} 本・${number(failedPages)} ページ</p>${conditions(run, '今回')}${run.executionError ? `<p class="worse">${escaped(run.executionError)}</p>` : ''}${run.browser?.screenshot ? `<p><a href="./${escaped(run.browser.screenshot)}">対象ページのスクリーンショット</a></p>` : ''}</section>
<dialog id="reproduce"><form method="dialog"><button>閉じる</button></form><h2>リリースタグで再検査</h2><p id="target"></p><div class="controls"><label>Sakutto リリースタグ ${versionControl}</label><label>実行モード <select id="mode"><option value="layout">レイアウト</option><option value="build">Chrome 拡張をビルド</option><option value="browser">ヘッドレスで再検査</option></select></label></div><pre id="command"></pre><div class="controls"><button id="copy" type="button">コマンドをコピー</button>${serve ? '<button id="execute" type="button">再検査を実行</button>' : ''}</div><p id="status" role="status"></p><pre id="log" hidden></pre></dialog>
<script id="data" type="application/json">${embedded({ symptoms, rows, serve: serve ?? null })}</script>
<script>${browserScript}</script></body></html>`;
}

/**
 * Generates a standalone side-by-side Before / After PNG comparison page (`diff.html`) for all
 * pages that have both before and after PNGs exported.
 */
export function renderDiffGallery(run: Run): string {
  const modeSubtitle =
    run.translator?.mode === 'local-server'
      ? `実モデル翻訳（${run.translator.model ?? 'local-server'}）`
      : '日本語スタブ翻訳';
  const cards = run.papers
    .flatMap((paper) =>
      (paper.exportedPdf?.pages ?? [])
        .filter((entry) => entry.beforePng && entry.afterPng)
        .map((entry) => {
          const pdfLinks = [
            entry.beforePdf
              ? `<a href="${escaped(entry.beforePdf)}" target="_blank" rel="noopener">修正前 PDF</a>`
              : null,
            entry.afterPdf
              ? `<a href="${escaped(entry.afterPdf)}" target="_blank" rel="noopener">修正後 PDF</a>`
              : null,
          ]
            .filter(Boolean)
            .join(' · ');
          const badge =
            entry.beforeChanges !== undefined && entry.afterChanges !== undefined
              ? ` · 変化ブロック: Before ${number(entry.beforeChanges)} / After ${number(entry.afterChanges)}`
              : '';
          return `<section class="pair">
  <div class="pair-head">
    <h2>${escaped(paper.id)} · p.${number(entry.page)}</h2>
    <p>${escaped(paper.category)} · ${escaped(paper.title)}${escaped(badge)}${pdfLinks ? ` · ${pdfLinks}` : ''}</p>
  </div>
  <div class="grid">
    <figure>
      <figcaption class="before">Before（修正前・赤枠）</figcaption>
      <a href="${escaped(entry.beforePng)}" target="_blank" rel="noopener"><img src="${escaped(entry.beforePng)}" alt="${escaped(`${paper.id} p.${entry.page} before`)}" loading="lazy"></a>
    </figure>
    <figure>
      <figcaption class="after">After（修正後・緑枠）</figcaption>
      <a href="${escaped(entry.afterPng)}" target="_blank" rel="noopener"><img src="${escaped(entry.afterPng)}" alt="${escaped(`${paper.id} p.${entry.page} after`)}" loading="lazy"></a>
    </figure>
  </div>
</section>`;
        }),
    )
    .join('\n');

  const count = run.papers.reduce(
    (sum, paper) =>
      sum +
      (paper.exportedPdf?.pages?.filter((entry) => entry.beforePng && entry.afterPng).length ?? 0),
    0,
  );

  return `<!doctype html>
<html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Before / After 差分一覧 · arXiv PDF 回帰検査</title>
<style>
:root{font:15px/1.5 system-ui,sans-serif;color:#162638;background:#f1f4f7;--accent:#145852;--border:#dae3e9}*{box-sizing:border-box}body{max-width:1680px;margin:auto;padding:24px clamp(14px,3vw,40px) 64px}header{background:#13372f;border-radius:16px;padding:24px 28px;color:#f1fbf7}header h1{margin:0 0 8px;font-size:clamp(1.4rem,3vw,2.1rem)}header p{margin:4px 0;color:#d4eae1}header a{color:#9de8d5}section.pair{background:white;border:1px solid var(--border);border-radius:12px;padding:18px;margin-top:20px}.pair-head h2{margin:0 0 4px;font-size:1.2rem}.pair-head p{margin:0 0 12px;color:#4a5d6d;font-size:.92rem}.pair-head a{color:var(--accent)}.grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:16px}figure{margin:0;border:1px solid var(--border);border-radius:8px;overflow:hidden;background:#fafcfd}figcaption{padding:8px 12px;font-weight:600;font-size:.92rem;border-bottom:1px solid var(--border)}figcaption.before{background:#fdf2f2;color:#9b1c1c}figcaption.after{background:#eefaf3;color:#0e6245}img{display:block;width:100%;height:auto}@media(max-width:960px){.grid{grid-template-columns:1fr}}
</style></head><body>
<header>
  <h1>Before / After 差分ページ一覧（${number(count)} ページ）</h1>
  <p>Sakutto ${escaped(revision(run.sakutto))} · ${escaped(modeSubtitle)}</p>
  <p><a href="./index.html">← ダッシュボード（index.html）へ戻る</a></p>
</header>
${cards || '<section class="pair"><p>比較対象の画像がありません。</p></section>'}
</body></html>`;
}
