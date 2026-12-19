import { createHash } from 'node:crypto';
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import {
  createLocalServerTranslator,
  type LocalServerConfig,
  type LocalServerFetch,
} from '@sakutto/core/server';
import type { LayoutBlock } from '../../../src/pdf/layout';
import { stubExpand } from '../../../src/pdf/stub.ts';
import { RULES, type TranslatorSummary } from './model.ts';

export type TranslatorMode = 'stub' | 'local-server';

export interface LocalServerTranslatorOptions {
  mode: 'local-server';
  serverUrl: string;
  model: string;
  parallel?: number;
  target?: string;
  form?: 'polite' | 'plain';
  allowRemote?: boolean;
  cachePath?: string;
  fetch?: LocalServerFetch;
}

export interface StubTranslatorOptions {
  mode: 'stub';
}

export type ArxivTranslatorOptions = StubTranslatorOptions | LocalServerTranslatorOptions;

export interface ArxivTranslator {
  readonly mode: TranslatorMode;
  /** Rule tag stored in `Run.rules.stub` so stub and real-model baselines never mix. */
  readonly ruleTag: string;
  translateBlocks(blocks: readonly LayoutBlock[]): Promise<Map<LayoutBlock, string>>;
  summary(): TranslatorSummary;
  dispose(): Promise<void>;
}

/** Stable cache key for one block's translation request. */
export function translationCacheKey(params: {
  model: string;
  target: string;
  form: string;
  sourceText: string;
}): string {
  return createHash('sha256')
    .update(JSON.stringify([params.model, params.target, params.form, params.sourceText]))
    .digest('hex');
}

/**
 * Append-only NDJSON disk cache for block translations.
 *
 * Writes each new entry immediately so an interrupted multi-hundred-paper run keeps every
 * translation it already paid for, and tolerates a truncated trailing line on reload.
 */
export class TranslationCache {
  readonly #path: string;
  readonly #entries = new Map<string, string>();
  #loaded = false;
  #dirReady = false;

  constructor(path: string) {
    this.#path = path;
  }

  get path(): string {
    return this.#path;
  }

  get size(): number {
    return this.#entries.size;
  }

  async load(): Promise<void> {
    if (this.#loaded) return;
    this.#loaded = true;
    let raw: string;
    try {
      raw = await readFile(this.#path, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    for (const line of raw.split(/\r?\n/u)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as { key?: unknown; translation?: unknown };
        if (typeof parsed.key === 'string' && typeof parsed.translation === 'string') {
          this.#entries.set(parsed.key, parsed.translation);
        }
      } catch {
        // Ignore a truncated line from a previous interrupted run.
      }
    }
  }

  get(key: string): string | undefined {
    return this.#entries.get(key);
  }

  async set(key: string, translation: string): Promise<void> {
    this.#entries.set(key, translation);
    if (!this.#dirReady) {
      await mkdir(dirname(this.#path), { recursive: true });
      this.#dirReady = true;
    }
    await appendFile(this.#path, `${JSON.stringify({ key, translation })}\n`, 'utf8');
  }
}

export async function createArxivTranslator(
  options: ArxivTranslatorOptions,
): Promise<ArxivTranslator> {
  if (options.mode === 'stub') {
    return {
      mode: 'stub',
      ruleTag: RULES.stub,
      async translateBlocks(blocks) {
        const result = new Map<LayoutBlock, string>();
        for (const block of blocks) result.set(block, stubExpand(block.text, RULES.expansion));
        return result;
      },
      summary: () => ({ mode: 'stub' }),
      dispose: async () => undefined,
    };
  }

  const target = options.target ?? RULES.target;
  const form = options.form ?? 'polite';
  const parallel = Math.max(1, options.parallel ?? 4);
  const config: LocalServerConfig = {
    baseUrl: options.serverUrl,
    model: options.model,
    apiKey: '',
    timeoutMs: 60_000,
    allowRemote: options.allowRemote ?? false,
    parallel,
  };
  const translator = createLocalServerTranslator(config, { tgt: target, form }, options.fetch);
  const cache = options.cachePath ? new TranslationCache(options.cachePath) : null;
  if (cache) await cache.load();

  let hits = 0;
  let misses = 0;
  let failed = 0;

  return {
    mode: 'local-server',
    ruleTag: `local-server:${options.model}`,
    async translateBlocks(blocks) {
      const result = new Map<LayoutBlock, string>();
      const pending: Array<{ block: LayoutBlock; key: string }> = [];

      for (const block of blocks) {
        const text = block.text.trim();
        if (!text) {
          result.set(block, '');
          continue;
        }
        const key = translationCacheKey({
          model: options.model,
          target,
          form,
          sourceText: text,
        });
        const cached = cache?.get(key);
        if (cached !== undefined) {
          hits++;
          result.set(block, cached);
          continue;
        }
        misses++;
        pending.push({ block, key });
      }

      if (pending.length === 0) return result;

      // Deduplicate identical source blocks within the same page before hitting the server.
      const byKey = new Map<string, { text: string; blocks: LayoutBlock[] }>();
      for (const { block, key } of pending) {
        const group = byKey.get(key);
        if (group) group.blocks.push(block);
        else byKey.set(key, { text: block.text.trim(), blocks: [block] });
      }

      const work = [...byKey.entries()];
      let cursor = 0;
      const worker = async (): Promise<void> => {
        for (;;) {
          const index = cursor++;
          const item = work[index];
          if (!item) return;
          const [key, group] = item;
          try {
            const translated = await translator.translateText(group.text);
            const output = translated.trim();
            if (cache && output.length > 0) await cache.set(key, output);
            for (const block of group.blocks) result.set(block, output);
          } catch {
            failed += group.blocks.length;
            for (const block of group.blocks) result.set(block, '');
          }
        }
      };

      const workerCount = Math.min(parallel, work.length);
      await Promise.all(Array.from({ length: workerCount }, () => worker()));
      return result;
    },
    summary: () => ({
      mode: 'local-server',
      model: options.model,
      serverUrl: options.serverUrl,
      ...(options.cachePath ? { cachePath: options.cachePath } : {}),
      hits,
      misses,
      failed,
    }),
    dispose: async () => undefined,
  };
}
