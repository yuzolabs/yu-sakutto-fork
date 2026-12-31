/**
 * Where the packaged pdf.js build lives, and how to load it.
 *
 * pdf.js is loaded from a packaged file rather than imported through the bundler because it
 * resolves its worker, its CMaps and its standard fonts relative to its own URL. An import
 * through the bundler would move the module into `chunks/` and every one of those lookups
 * would then point at a directory that does not exist. The packaged files are the *legacy*
 * build: the modern one of pdf.js 6 calls recent built-ins such as
 * `Map.prototype.getOrInsertComputed` and `Math.sumPrecise` directly, while the legacy one
 * polyfills them and is transpiled for Chrome 125, the manifest's minimum.
 *
 * Everything pdf.js fetches at run time is packaged beside it: the CMaps, the standard font
 * substitutes and the WebAssembly decoders under `wasm/`. A PDF is never opened with a request
 * leaving the extension.
 */
export const PDFJS_ASSET_DIRECTORY = 'vendor/pdfjs';

/** The packaged Japanese font used when writing translated PDFs. */
export const EXPORT_FONT_PATH = 'vendor/fonts/MPLUS1p-Regular.ttf';

export interface PdfjsAssetUrls {
  /** The library module, imported dynamically. */
  library: string;
  /** The worker module, handed to pdf.js through `GlobalWorkerOptions`. */
  worker: string;
  /** Base URL for the CMaps, with a trailing slash. */
  cmaps: string;
  /** Base URL for the standard font substitutes, with a trailing slash. */
  standardFonts: string;
  /** Base URL for the WebAssembly image decoders, with a trailing slash. */
  wasm: string;
}

export function resolvePdfjsAssetUrls(extensionUrl: (path: string) => string): PdfjsAssetUrls {
  const base = extensionUrl(PDFJS_ASSET_DIRECTORY);
  return {
    library: `${base}/build/pdf.min.mjs`,
    worker: `${base}/build/pdf.worker.min.mjs`,
    cmaps: `${base}/cmaps/`,
    standardFonts: `${base}/standard_fonts/`,
    wasm: `${base}/wasm/`,
  };
}

/** Extension-local URL of the font, fetched (never from the network) at export time. */
export function resolveExportFontUrl(extensionUrl: (path: string) => string): string {
  return extensionUrl(EXPORT_FONT_PATH as never);
}

/** The subset of the pdf.js module this extension uses. */
export interface PdfjsModule {
  getDocument: (source: { data: Uint8Array } & Record<string, unknown>) => {
    promise: Promise<import('./extract').PdfDocument>;
    destroy: () => Promise<void>;
  };
  GlobalWorkerOptions: { workerSrc: string };
  /** The operator codes, used to find a page's drawing areas. */
  OPS: Record<string, number>;
}

let loading: Promise<PdfjsModule> | null = null;

/**
 * Loads pdf.js once per document.
 *
 * `import()` of a URL is the only way to keep the module's own location: a static import is
 * rewritten by the bundler and the file then lives somewhere the relative asset paths do not
 * describe. The URL is built from `chrome.runtime.getURL`, so it can only ever point inside
 * the extension package.
 */
export function loadPdfjs(assets: PdfjsAssetUrls): Promise<PdfjsModule> {
  if (!loading) {
    loading = (import(/* @vite-ignore */ assets.library) as Promise<PdfjsModule>).then((module) => {
      module.GlobalWorkerOptions.workerSrc = assets.worker;
      return module;
    });
    loading.catch(() => {
      loading = null;
    });
  }
  return loading;
}
