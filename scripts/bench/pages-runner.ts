import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium, type BrowserContext, type Page, type Worker } from '@playwright/test';

import { chromeExtensionDir } from '../extension-output.ts';
import {
  JA_TOKENS_PER_CHAR,
  MODEL_ID,
  ROOT,
  clearCache,
  ensureModel,
  log,
  assertLocalServerBackend,
  prepareModel,
  readStatus,
  routeModel,
  settings,
  startLocalServerTap,
  type BenchLocalServer,
  type BenchTier,
  type ChromeApi,
  type LocalServerTap,
} from './host.ts';
import {
  HEADLINE_PAGE,
  acceleratorFor,
  appendHistory,
  comparableRun,
  headlineFor,
  type BenchHeadline,
  comparisonRows,
  isUnmeasuredRecord,
  measurableRecords,
  medianMetric,
  parseHistory,
  recordsOfRun,
  runSummary,
  TIMING_METRICS,
  type BenchEngine,
  type BenchMachine,
  type BenchMetricKey,
  type BenchRecord,
} from './history.ts';
import {
  MOCK_TIMEOUT_MS,
  PAGE_TIMEOUT_MS,
  commitRatePerSecond,
  installMockPace,
  installPageRecorder,
  startPageRecorder,
  waitForPageRecorder,
  type MockPace,
} from './page-metrics.ts';
import { BENCH_PAGES, type BenchPage } from './pages.ts';
import { startStaticServer } from './static.ts';
import { stageExtension } from './stable-extension.ts';

export type BenchMode = 'mock' | 'live';

export const DEFAULT_HISTORY_PATH = resolve(ROOT, 'bench/history/pages.jsonl');
export const RUNS_DIR = resolve(ROOT, 'bench/results/pages');
export const VIEWPORT = { width: 1280, height: 800 };

/**
 * Runs Prettier over a generated report, with the repository's own configuration.
 *
 * The bench writes tables by hand, and `pnpm format:check` covers the checked-in reports,
 * so an unformatted report fails CI on whichever machine recorded it. Formatting here keeps
 * the recording step from producing a file that has to be fixed by hand afterwards. A
 * missing Prettier is not fatal: the report is still written, just as generated.
 */
async function formatMarkdown(markdown: string): Promise<string> {
  try {
    const prettier = await import('prettier');
    const config = (await prettier.resolveConfig(ROOT)) ?? {};
    return await prettier.format(markdown, { ...config, parser: 'markdown' });
  } catch {
    return markdown;
  }
}

/**
 * Japanese runs about 1.3 tokens per character for this model family. The same constant
 * the older model bench uses, so the two outputs can be read side by side.
 */
export interface RunPageBenchOptions {
  mode: BenchMode;
  /** Extension directory. The mock mode expects the fake-engine build. */
  extension?: string | undefined;
  /** Which fixtures to run. Defaults to every page. */
  only?: string | readonly string[] | undefined;
  /** Repetitions per fixture; the summary reports the median. */
  samples?: number | undefined;
  /** Label grouping this run in the history. */
  run?: string | undefined;
  /** Append to the JSONL history. False leaves the checked-in history untouched. */
  writeHistory?: boolean | undefined;
  historyPath?: string | undefined;
  /** Compare against an earlier run label, or the newest different one in the history. */
  compare?: string | undefined;
  /** Write `bench/results/pages/<run>.md`. */
  writeSummary?: boolean | undefined;
  /** Cached GGUF for live mode. */
  modelPath?: string | undefined;
  /** Compute tier for live mode: `auto` keeps the probe, the others force GPU or a CPU size. */
  tier?: BenchTier | undefined;
  /**
   * When set, live mode talks to this OpenAI-compatible server instead of loading the GGUF.
   * The server must already be running. Not a speed claim: record WebGPU and this run
   * separately on the same Mac.
   */
  localServer?: BenchLocalServer | undefined;
  /** Called after every fixture so a caller can stream progress. */
  onRecord?: ((record: BenchRecord) => void) | undefined;
  /** Which page-reveal mode the mock harness stores before translating. */
  reveal?: 'smooth' | 'stream' | 'sentence' | undefined;
  /** Keep the raw per-block request/write trace on the returned records. */
  captureTrace?: boolean | undefined;
  /** Override the synthetic fake-engine pace for mock-mode smoke tests. Defaults to MOCK_PACE. */
  mockPace?: MockPace | undefined;
}

export interface RunPageBenchResult {
  run: string;
  mode: BenchMode;
  commit: string;
  dirty: boolean;
  records: BenchRecord[];
  /** The two summary numbers, derived from `records`. */
  headline: BenchHeadline;
  summary: string;
  summaryPath: string | null;
  historyPath: string | null;
  table: string;
  comparisons: { metric: BenchMetricKey; text: string }[];
}

function git(args: readonly string[]): string {
  return execFileSync('git', [...args], { cwd: ROOT, encoding: 'utf8' }).trim();
}

/**
 * Files the bench writes itself. Changing them is not a code change, and a run would
 * otherwise mark itself dirty merely by appending its own history line, which would make
 * every record look untrustworthy.
 */
const BENCH_OUTPUT_PATHS = ['bench/history', 'bench/results'] as const;

export function workingTree(): { commit: string; dirty: boolean } {
  try {
    const commit = git(['rev-parse', 'HEAD']);
    const status = git([
      'status',
      '--porcelain',
      '--untracked-files=no',
      '--',
      '.',
      ...BENCH_OUTPUT_PATHS.map((path) => `:(exclude)${path}`),
    ]);
    return { commit, dirty: status.length > 0 };
  } catch {
    // A source archive has no git metadata. The record still validates; the commit is a
    // placeholder so a reader can tell the numbers were not taken from a clone.
    return { commit: '0000000', dirty: true };
  }
}

async function waitForServiceWorker(context: BrowserContext): Promise<Worker> {
  const existing = context.serviceWorkers()[0];
  if (existing) return existing;
  return context.waitForEvent('serviceworker', { timeout: 30_000 });
}

interface ExtensionHarness {
  context: BrowserContext;
  worker: Worker;
  options: Page;
  engine: BenchEngine;
  machine: Omit<BenchMachine, 'viewport'>;
  localServerTap: LocalServerTap | null;
  close: () => Promise<void>;
}

function launchArgs(extension: string, mode: BenchMode): string[] {
  // Linux/NVIDIA needs Dawn's Vulkan path, its NVIDIA f16 toggle, and a non-headless
  // launch; otherwise Chromium falls back to SwiftShader / lacks shader-f16 and live
  // benches silently measure CPU WASM (same flags as scripts/bench/pdf-run.ts).
  const linuxLiveGpu = process.platform === 'linux' && mode === 'live';
  return [
    `--disable-extensions-except=${extension}`,
    `--load-extension=${extension}`,
    ...(linuxLiveGpu ? [] : ['--headless=new']),
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-sync',
    '--no-first-run',
    '--disable-default-apps',
    // The extension translates with PLaMo only, but Chrome's own translator is disabled
    // anyway: a browser-level translation would change the page under the recorder and
    // blur which engine a number describes.
    '--disable-features=Translate,TranslateUI,DisableLoadExtensionCommandLineSwitch',
    '--enable-precise-memory-info',
    ...(linuxLiveGpu
      ? [
          '--enable-unsafe-webgpu',
          '--enable-features=Vulkan,VulkanFromANGLE,DefaultANGLEVulkan',
          '--enable-dawn-features=vulkan_enable_f16_on_nvidia',
          '--ignore-gpu-blocklist',
        ]
      : []),
  ];
}

/**
 * Reads the built content script to see which engine it carries. The fake engine is the
 * only build that understands the synthetic pace attribute, so it doubles as a marker.
 * A mismatched build is the easiest way to get a meaningless run, so it is checked up
 * front instead of surfacing as a five-minute timeout.
 */
async function builtEngine(extension: string): Promise<'fake' | 'real' | 'unknown'> {
  try {
    const bundle = await readFile(resolve(extension, 'content-scripts/content.js'), 'utf8');
    if (bundle.includes('data-bench-pace')) return 'fake';
    return 'real';
  } catch {
    return 'unknown';
  }
}

async function openHarness(
  mode: BenchMode,
  extension: string,
  modelPath: string,
  tier: BenchTier,
  extras: {
    localServer?: BenchLocalServer;
    reveal?: 'smooth' | 'stream' | 'sentence';
  } = {},
): Promise<ExtensionHarness> {
  await readFile(resolve(extension, 'manifest.json'));

  let localServerTap: LocalServerTap | null = null;
  let preparedExtras = extras;
  let context: BrowserContext | null = null;
  let profile = resolve(ROOT, 'bench/.chrome-profile');
  let temporary: string | null = null;

  const dropProfile = async (): Promise<void> => {
    if (temporary !== null) await rm(temporary, { recursive: true, force: true });
  };
  const abort = async (error: unknown): Promise<never> => {
    await context?.close().catch(() => undefined);
    await dropProfile();
    await localServerTap?.close().catch(() => undefined);
    throw error;
  };

  try {
    if (mode === 'live' && extras.localServer) {
      localServerTap = await startLocalServerTap(extras.localServer.url);
      preparedExtras = {
        localServer: { ...extras.localServer, url: localServerTap.url },
      };
    }

    if (mode === 'mock') {
      // A fresh profile per run keeps a stale site rule or a warm translation cache from
      // making one sample faster than the next.
      temporary = await mkdtemp(join(tmpdir(), 'sakutto-bench-'));
      profile = temporary;
    }
    await mkdir(profile, { recursive: true });

    context = await chromium.launchPersistentContext(profile, {
      headless: false,
      locale: 'en-US',
      viewport: VIEWPORT,
      args: launchArgs(extension, mode),
    });
    context.setDefaultTimeout(180_000);
    context.setDefaultNavigationTimeout(60_000);

    if (mode === 'live' && extras.localServer === undefined) await routeModel(context, modelPath);

    const worker = await waitForServiceWorker(context);
    const extensionId = new URL(worker.url()).host;
    const options = await context.newPage();
    await options.goto(`chrome-extension://${extensionId}/options.html`);

    let engine: BenchEngine;
    if (mode === 'live') {
      const prepared = await prepareModel(options, tier, preparedExtras);
      log(
        'page-bench',
        `download ${String(prepared.downloadMs)}ms warm ${String(prepared.warmMs)}ms ${
          prepared.status.backend ?? 'unknown'
        } threads ${String(prepared.status.threads)}`,
      );
      engine = {
        label: prepared.status.backend ?? 'plamo',
        backend: prepared.status.backend,
        tier: prepared.status.tier,
        threads: prepared.status.threads,
        chromeTranslator: prepared.status.chromeSupported,
        model: extras.localServer?.model ?? MODEL_ID,
        ...acceleratorFor({ mode: 'live', backend: prepared.status.backend }),
      };
    } else {
      await options.evaluate(
        async (stored) => {
          const chrome = (globalThis as unknown as { chrome: ChromeApi }).chrome;
          await chrome.storage.local.set({ settings: stored, siteRules: {} });
        },
        settings('auto', extras.reveal === undefined ? {} : { reveal: extras.reveal }),
      );
      const status = await readStatus(options).catch(() => null);
      engine = {
        label: 'mock',
        backend: null,
        tier: status?.tier ?? null,
        threads: null,
        chromeTranslator: false,
        model: null,
        ...acceleratorFor({ mode: 'mock', backend: null }),
      };
    }

    const isolated = await options.evaluate(() => crossOriginIsolated);
    const cores = await options.evaluate(() => navigator.hardwareConcurrency);
    const userAgent = await options.evaluate(() => navigator.userAgent);
    const platform = await options.evaluate(() => navigator.platform);
    const launched = context;

    return {
      context: launched,
      worker,
      options,
      engine,
      machine: { platform, cores, userAgent, crossOriginIsolated: isolated },
      localServerTap,
      close: async () => {
        await launched.close();
        await dropProfile();
        await localServerTap?.close().catch(() => undefined);
      },
    };
  } catch (error) {
    return abort(error);
  }
}

/** Sends the same `page:command` message the popup and the Alt+A shortcut send. */
async function commandPage(worker: Worker, page: Page, name: 'toggle' | 'restore'): Promise<void> {
  const url = page.url();
  await worker.evaluate(
    async ({ url: target, command }) => {
      const chrome = (globalThis as unknown as { chrome: ChromeApi }).chrome;
      const matched = await chrome.tabs.query({ url: target });
      const tabId = matched[0]?.id;
      if (tabId === undefined) throw new Error('The fixture tab was not found.');
      await chrome.scripting.executeScript({
        target: { tabId },
        files: ['/content-scripts/content.js'],
      });
      await chrome.tabs.sendMessage(tabId, { type: 'page:command', command });
    },
    { url, command: name },
  );
}

async function measurePage(input: {
  harness: ExtensionHarness;
  origin: string;
  fixture: BenchPage;
  mode: BenchMode;
  run: string;
  sample: number;
  samples: number;
  tree: { commit: string; dirty: boolean };
  captureTrace: boolean;
  mockPace?: MockPace | undefined;
}): Promise<BenchRecord> {
  const { harness, fixture } = input;
  if (input.mode === 'live') await clearCache(harness.options);

  const page = await harness.context.newPage();
  await page.setViewportSize(VIEWPORT);
  try {
    await page.goto(`${input.origin}/${fixture.file}`, { waitUntil: 'load' });
    const timeoutMs =
      input.mode === 'mock' ? (fixture.mockTimeoutMs ?? MOCK_TIMEOUT_MS) : PAGE_TIMEOUT_MS;
    await installPageRecorder(page, timeoutMs);
    if (input.mode === 'mock') await installMockPace(page, input.mockPace);
    await startPageRecorder(page);
    const startedAt = Date.now();
    await commandPage(harness.worker, page, 'toggle');
    const recorded = await waitForPageRecorder(page, timeoutMs);
    const wallMs = Date.now() - startedAt;

    const outputChars = await page.evaluate(() => {
      let total = 0;
      for (const element of document.querySelectorAll('[data-bench-id]')) {
        const kind = element.getAttribute('data-bench');
        if (kind === 'code') continue;
        total += (element.textContent ?? '').trim().length;
      }
      return total;
    });

    const seconds = (recorded.fullPageMs ?? wallMs) / 1000;
    const estimatedOutputTokensPerSecond =
      input.mode === 'live' && recorded.fullPageMs !== null && seconds > 0
        ? Math.round(((outputChars * JA_TOKENS_PER_CHAR) / seconds) * 10) / 10
        : null;

    log(
      'page-bench',
      `${fixture.name} #${String(input.sample)} first ${String(
        recorded.firstVisibleTextMs,
      )}ms viewport ${String(recorded.viewportDoneMs)}ms full ${String(recorded.fullPageMs)}ms ${
        recorded.state ?? 'no-state'
      } ${recorded.progress ?? ''}`,
    );

    return {
      schema: 1,
      run: input.run,
      mode: input.mode,
      commit: input.tree.commit,
      dirty: input.tree.dirty,
      at: new Date(Date.now() - wallMs).toISOString(),
      page: fixture.name,
      sample: input.sample,
      samples: input.samples,
      headline: fixture.name === HEADLINE_PAGE,
      engine: harness.engine,
      machine: { ...harness.machine, viewport: VIEWPORT },
      metrics: {
        firstTextMs: recorded.firstTextMs,
        firstVisibleTextMs: recorded.firstVisibleTextMs,
        viewportDoneMs: recorded.viewportDoneMs,
        fullPageMs: recorded.fullPageMs,
        commitsPerSecond: commitRatePerSecond(recorded),
        outputChars,
        estimatedOutputTokensPerSecond,
        reportedRate: recorded.rate,
        engineWork: {
          batches: recorded.perf?.batches ?? null,
          pieces: recorded.perf?.pieces ?? null,
          engineMs: recorded.perf?.engineMs ?? null,
          requestMs: recorded.perf?.requestMs ?? null,
          ttfbMs: recorded.perf?.ttfbMs ?? null,
          paintMs: recorded.perf?.paintMs ?? null,
          domWriteMs: recorded.perf?.domWriteMs ?? null,
        },
        blocks: recorded.blocks,
        lateBlocks: recorded.lateBlocks,
        cls: recorded.cls,
        layoutShifts: recorded.layoutShifts,
        engines: recorded.engines,
        codeUntouched: recorded.codeUntouched,
        state: recorded.state,
        progress: recorded.progress,
        timedOut: recorded.timedOut,
        ...(recorded.unfinished.length > 0 ? { unfinished: recorded.unfinished } : {}),
      },
      ...(input.captureTrace
        ? {
            trace: {
              perf: recorded.perf?.blocks ?? [],
              dom: recorded.blockTimeline,
            },
          }
        : {}),
      ...(input.mode === 'mock'
        ? {
            notes:
              'Mock translator: measures scheduling, splitting, painting and harness overhead, not model speed.',
          }
        : {}),
    };
  } finally {
    await page.close();
  }
}

function table(records: readonly BenchRecord[]): string {
  const header = [
    '| Page | First visible text (ms) | Request → token → paint (ms) | Viewport done (ms) | Full page (ms) | Blocks/s | Output chars |',
    '| --- | ---: | --- | ---: | ---: | ---: | ---: |',
  ];
  const pages = [...new Set(records.map((record) => record.page))];
  const rows = pages.map((name) => {
    const samples = records.filter((record) => record.page === name);
    const cell = (metric: BenchMetricKey): string => {
      const value = medianMetric(samples, metric);
      return value === null ? '—' : String(value);
    };
    // One sample carries the breakdown of the page's own first painted word: how long
    // before the engine request, before its first token, and before that token reached
    // the DOM. Older history (or another build) has no latency fields.
    const latency = samples.find(
      (sample) =>
        sample.metrics.engineWork.requestMs !== null &&
        sample.metrics.engineWork.ttfbMs !== null &&
        sample.metrics.engineWork.paintMs !== null,
    );
    const breakdown = latency
      ? `${String(latency.metrics.engineWork.requestMs)} / ${String(
          latency.metrics.engineWork.ttfbMs,
        )} / ${String(latency.metrics.engineWork.paintMs)}`
      : '—';
    return `| ${name} | ${cell('firstVisibleTextMs')} | ${breakdown} | ${cell(
      'viewportDoneMs',
    )} | ${cell('fullPageMs')} | ${cell('commitsPerSecond')} | ${String(
      samples[0]?.metrics.outputChars ?? 0,
    )} |`;
  });
  return [...header, ...rows].join('\n');
}

async function readHistory(path: string): Promise<BenchRecord[]> {
  try {
    const text = await readFile(path, 'utf8');
    const { records, problems } = parseHistory(text);
    if (problems.length > 0) {
      log(
        'page-bench',
        `history has ${String(problems.length)} unreadable line(s): ${problems[0]}`,
      );
    }
    return records;
  } catch {
    return [];
  }
}

export function defaultRunLabel(mode: BenchMode, at = new Date()): string {
  return `${mode}-${at.toISOString().replace(/[:.]/gu, '-').slice(0, 19)}`;
}

/**
 * Runs the fixture set against a real unpacked extension in Chromium and returns the
 * records. The CLI and the CI guard both go through this function so there is exactly
 * one code path for a measured page.
 */
export async function runPageBench(options: RunPageBenchOptions): Promise<RunPageBenchResult> {
  const mode = options.mode;
  const requested = resolve(options.extension ?? chromeExtensionDir(ROOT, 'fixture'));
  // A live run always loads from the same path so the extension keeps one origin, and with
  // it one copy of the model in the profile. See `stable-extension.ts`.
  const extension = mode === 'live' ? await stageExtension(requested) : requested;
  const samples = options.samples !== undefined && options.samples > 0 ? options.samples : 1;
  const run = options.run ?? defaultRunLabel(mode);
  const historyPath = options.historyPath ?? DEFAULT_HISTORY_PATH;
  const writeHistory = options.writeHistory ?? true;
  const writeSummary = options.writeSummary ?? true;
  const tree = workingTree();
  const modelPath = resolve(
    options.modelPath ?? resolve(ROOT, 'bench/.cache/plamo-3-translate-0.8b-Q4_K_M.gguf'),
  );

  const names = typeof options.only === 'string' && options.only ? [options.only] : options.only;
  const fixtures = names ? BENCH_PAGES.filter((page) => names.includes(page.name)) : BENCH_PAGES;
  if (fixtures.length === 0 || (names && fixtures.length !== names.length)) {
    throw new Error(
      `Unknown page "${options.only ?? ''}". Known pages: ${BENCH_PAGES.map(
        (page) => page.name,
      ).join(', ')}.`,
    );
  }

  // Check the build before the 573 MB model download: a fake build in live mode is a
  // configuration mistake, and waiting for the download first only wastes the reader's
  // bandwidth before reporting it.
  const build = await builtEngine(extension);
  if (mode === 'mock' && build === 'real') {
    throw new Error(
      `The extension at ${extension} was built without the fake engine. Run "pnpm bench:build:mock" first, or use "pnpm bench:live".`,
    );
  }
  if (mode === 'live' && build === 'fake') {
    throw new Error(
      `The extension at ${extension} is a fake-engine build. Run "pnpm bench:build:live" first.`,
    );
  }

  const localServer = options.localServer;
  if (mode === 'live' && localServer === undefined) await ensureModel(modelPath);

  const server = await startStaticServer({ directory: resolve(ROOT, 'bench/pages') });
  let harness: ExtensionHarness;
  try {
    harness = await openHarness(mode, extension, modelPath, options.tier ?? 'auto', {
      ...(localServer === undefined ? {} : { localServer }),
      ...(options.reveal === undefined ? {} : { reveal: options.reveal }),
    });
  } catch (error) {
    // A rejected build must not leave the static server holding the process open.
    await server.close();
    throw error;
  }
  const records: BenchRecord[] = [];
  let completionsSeen = 0;

  try {
    for (let index = 0; index < samples; index += 1) {
      for (const fixture of fixtures) {
        const record = await measurePage({
          harness,
          origin: server.origin,
          fixture,
          mode,
          run,
          sample: index + 1,
          samples,
          tree,
          captureTrace: options.captureTrace === true,
          mockPace: options.mockPace,
        });
        records.push(record);
        if (mode === 'live' && localServer) {
          assertLocalServerBackend(await readStatus(harness.options));
          const seen = harness.localServerTap?.completions ?? 0;
          if (seen <= completionsSeen) {
            throw new Error(
              `Local-server bench expected /v1/completions after ${fixture.name}, saw ${String(seen)} (was ${String(completionsSeen)})`,
            );
          }
          completionsSeen = seen;
        }
        options.onRecord?.(record);
      }
    }
  } finally {
    await harness.close();
    await server.close();
  }

  if (
    mode === 'live' &&
    localServer &&
    (completionsSeen === 0 || records.some(isUnmeasuredRecord))
  ) {
    throw new Error(
      'Local-server bench recorded no successful /v1/completions; history not written.',
    );
  }
  const measured = measurableRecords(records);
  if (measured.length === 0) {
    throw new Error('Bench produced empty metrics; history not written.');
  }

  const history = await readHistory(historyPath);
  // An automatic comparison needs a run of the same mode over the same fixtures: mock and
  // live durations are on different scales, and a `--only` run has no row for the others.
  // An explicit --compare still wins; the summary warns when that pair spans modes.
  const compareWith =
    options.compare ??
    comparableRun(
      history,
      run,
      mode,
      measured.map((record) => record.page),
    );

  const summary = runSummary({
    run,
    mode,
    commit: tree.commit,
    dirty: tree.dirty,
    at: measured[0]?.at ?? new Date().toISOString(),
    records: measured,
    ...(compareWith
      ? { before: { run: compareWith, records: recordsOfRun(history, compareWith) } }
      : {}),
  });

  let summaryPath: string | null = null;
  if (writeSummary) {
    await mkdir(RUNS_DIR, { recursive: true });
    summaryPath = resolve(RUNS_DIR, `${run}.md`);
    // `pnpm format:check` runs over the repository, so a report nobody hand-formatted would
    // fail CI on the machine that recorded it. Format here, where the tables are generated.
    await writeFile(summaryPath, await formatMarkdown(summary));
  }
  if (writeHistory) {
    await mkdir(resolve(historyPath, '..'), { recursive: true });
    // A trace is a tooling detail of one run, not a history row: drop it so the JSONL
    // stays small and comparable across commits.
    await appendHistory(
      historyPath,
      measured.map((record) => {
        const stored = { ...record };
        delete stored.trace;
        return stored;
      }),
    );
  }

  const comparisons: { metric: BenchMetricKey; text: string }[] = [];
  if (compareWith) {
    for (const metric of TIMING_METRICS) {
      const rows = comparisonRows(recordsOfRun(history, compareWith), measured, metric).filter(
        (row) => row.before !== null && row.after !== null,
      );
      if (rows.length === 0) continue;
      comparisons.push({
        metric,
        text: rows
          .map(
            (row) =>
              `${row.page} ${String(row.before)} -> ${String(row.after)} (${String(row.percent ?? '?')}%)`,
          )
          .join('  '),
      });
    }
  }

  return {
    run,
    mode,
    commit: tree.commit,
    dirty: tree.dirty,
    records: measured,
    headline: headlineFor(measured),
    summary,
    summaryPath,
    historyPath: writeHistory ? historyPath : null,
    table: table(measured),
    comparisons,
  };
}
