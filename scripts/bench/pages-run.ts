import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

import { normalizeParallel } from '@sakutto/core/engine/local-server/url';
import { chromeExtensionDir } from '../extension-output.ts';
import { ROOT, arg, has, log, type BenchTier } from './host.ts';
import { runPageBench, type BenchMode } from './pages-runner.ts';

function mode(): BenchMode {
  const value = arg('--mode') ?? 'mock';
  if (value !== 'mock' && value !== 'live') {
    throw new Error(`--mode must be "mock" or "live", not "${value}".`);
  }
  return value;
}

function reveal(): 'smooth' | 'stream' | 'sentence' | undefined {
  const value = arg('--reveal');
  if (value === undefined) return undefined;
  if (value !== 'smooth' && value !== 'stream' && value !== 'sentence') {
    throw new Error(`--reveal must be smooth, stream or sentence, not "${value}".`);
  }
  return value;
}

function tier(): BenchTier {
  const value = arg('--tier') ?? 'auto';
  if (value !== 'auto' && value !== 'g' && value !== 'c8' && value !== 'c4') {
    throw new Error(`--tier must be auto, g, c8 or c4, not "${value}".`);
  }
  return value;
}

async function main(): Promise<void> {
  const runMode = mode();
  const samplesArg = Number(arg('--samples') ?? '1');

  const extension = resolve(arg('--extension') ?? chromeExtensionDir(ROOT, 'fixture'));
  if (!existsSync(resolve(extension, 'manifest.json'))) {
    throw new Error(
      `No built extension at ${extension}. Run "pnpm bench:build:mock" (or "pnpm bench:build:live") first.`,
    );
  }

  const localServerUrl = arg('--local-server-url');
  const localServerModel = arg('--local-server-model') ?? '';
  const localServerParallel = arg('--local-server-parallel');
  const result = await runPageBench({
    mode: runMode,
    extension,
    samples: Number.isInteger(samplesArg) && samplesArg > 0 ? samplesArg : 1,
    ...(arg('--only') !== undefined ? { only: arg('--only') } : {}),
    ...(arg('--run') !== undefined ? { run: arg('--run') } : {}),
    ...(arg('--compare') !== undefined ? { compare: arg('--compare') } : {}),
    ...(arg('--model') !== undefined ? { modelPath: arg('--model') } : {}),
    tier: tier(),
    ...(reveal() === undefined ? {} : { reveal: reveal() }),
    ...(localServerUrl === undefined
      ? {}
      : {
          localServer: {
            url: localServerUrl,
            model: localServerModel,
            ...(localServerParallel === undefined
              ? {}
              : { parallel: normalizeParallel(Number(localServerParallel)) }),
          },
        }),
    ...(arg('--history') !== undefined ? { historyPath: resolve(arg('--history') ?? '') } : {}),
    writeHistory: !has('--no-history'),
    writeSummary: !has('--no-summary'),
  });

  console.log(result.table);
  console.log('');
  for (const comparison of result.comparisons) {
    console.log(`${comparison.metric}: ${comparison.text}`);
  }
  if (result.summaryPath) log('page-bench', `summary ${result.summaryPath}`);
  log(
    'page-bench',
    result.historyPath === null
      ? 'history not written (--no-history)'
      : `history ${result.historyPath}`,
  );
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
