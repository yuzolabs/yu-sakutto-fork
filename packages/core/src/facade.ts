import { TranslationCache } from './engine/cache/cache';
import { CachingEngine } from './engine/cache/caching-engine';
import type { TranslationCacheStore } from './engine/cache/store';
import { EngineError } from './engine/errors';
import { CONTEXT_TOKENS, WEBGPU_CONTEXT_PER_SLOT } from './engine/in-browser/backend';
import { SakuttoTranslationEngine } from './engine/in-browser/engine';
import type { LlamaRuntime } from './engine/in-browser/runtime';
import type {
  Engine,
  Formality,
  GlossaryEntry,
  TranslateOptions,
  TranslateSegment,
  TranslationChunk as EngineChunk,
} from './engine/types';

export type TranslationChunk =
  | Omit<Extract<EngineChunk, { textDelta: string }>, 'engine'>
  | Omit<Extract<EngineChunk, { final: string }>, 'engine'>;

/** User-facing translation options. Only `tgt` is required. */
export interface SakuttoTranslateOptions {
  src?: string | undefined;
  tgt: string;
  form?: Formality | undefined;
  glossary?: readonly GlossaryEntry[] | undefined;
  context?: string | undefined;
  priority?: number | undefined;
  signal?: AbortSignal | undefined;
  eager?: boolean | undefined;
  preempt?: boolean | undefined;
  bypassCache?: boolean | undefined;
}

function engineOptions(options: SakuttoTranslateOptions): TranslateOptions {
  return {
    src: options.src,
    tgt: options.tgt,
    form: options.form ?? 'polite',
    glossary: options.glossary,
    context: options.context,
    priority: options.priority ?? 0,
    signal: options.signal ?? new AbortController().signal,
    eager: options.eager,
    preempt: options.preempt,
    bypassCache: options.bypassCache,
  };
}

/** Stream chunks with Sakutto's defaults applied. */
export async function* translateSegments(
  engine: Engine,
  segments: readonly TranslateSegment[],
  options: SakuttoTranslateOptions,
): AsyncIterable<TranslationChunk> {
  const resolved = engineOptions(options);
  resolved.signal.throwIfAborted();
  for await (const chunk of engine.translate(segments, resolved)) {
    resolved.signal.throwIfAborted();
    if ('engine' in chunk) {
      const publicChunk = { ...chunk };
      delete publicChunk.engine;
      yield publicChunk;
    } else {
      yield chunk;
    }
  }
  resolved.signal.throwIfAborted();
}

/**
 * Collect a streamed translation. A `restart` chunk discards the earlier partial text;
 * an error chunk rejects instead of silently returning source text.
 */
export async function collectTranslation(
  engine: Engine,
  segments: readonly TranslateSegment[],
  options: SakuttoTranslateOptions,
): Promise<Map<string, string>> {
  const output = new Map<string, string>();
  const unfinished = new Set(segments.map((segment) => segment.id));

  for await (const chunk of translateSegments(engine, segments, options)) {
    if (chunk.error === true) {
      throw new EngineError('unknown', `Translation failed for segment ${chunk.id}.`, {
        retryable: true,
      });
    }
    if (chunk.restart === true) output.set(chunk.id, '');
    if (typeof chunk.textDelta === 'string') {
      output.set(chunk.id, (output.get(chunk.id) ?? '') + chunk.textDelta);
    } else if (typeof chunk.final === 'string') {
      output.set(chunk.id, chunk.final);
      unfinished.delete(chunk.id);
    }
  }

  if (unfinished.size > 0) {
    throw new EngineError(
      'unknown',
      `Translation ended before ${unfinished.size} segment(s) finished.`,
      {
        retryable: true,
      },
    );
  }
  return output;
}

/** Translate one string and return its final text. */
export async function translateText(
  engine: Engine,
  text: string,
  options: SakuttoTranslateOptions,
): Promise<string> {
  const result = await collectTranslation(engine, [{ id: 'text', text }], options);
  return result.get('text') ?? '';
}

type Defaults = Partial<SakuttoTranslateOptions>;
type TargetDefault = Defaults & Pick<SakuttoTranslateOptions, 'tgt'>;
type CallOptions<HasDefault extends boolean> = HasDefault extends true
  ? [options?: Defaults]
  : [options: SakuttoTranslateOptions];

export interface SakuttoTranslator<HasDefault extends boolean = false> {
  translateText(text: string, ...options: CallOptions<HasDefault>): Promise<string>;
  translate(
    segments: readonly TranslateSegment[],
    ...options: CallOptions<HasDefault>
  ): AsyncIterable<TranslationChunk>;
  collectTranslation(
    segments: readonly TranslateSegment[],
    ...options: CallOptions<HasDefault>
  ): Promise<Map<string, string>>;
}

type TranslatorInput =
  | { engine: Engine }
  | {
      runtime: LlamaRuntime;
      cache?: { store: TranslationCacheStore; modelId: string };
    };

export function createTranslator(
  input: TranslatorInput & { defaults: TargetDefault },
): SakuttoTranslator<true>;
export function createTranslator(
  input: TranslatorInput & { defaults?: Defaults },
): SakuttoTranslator;
export function createTranslator(
  input: TranslatorInput & { defaults?: Defaults },
): SakuttoTranslator<true> {
  const engine = 'engine' in input ? input.engine : createRuntimeEngine(input.runtime, input.cache);
  const withDefaults = (options?: Defaults): SakuttoTranslateOptions => {
    const tgt = options?.tgt ?? input.defaults?.tgt;
    if (!tgt) throw new TypeError('A target language (tgt) is required.');
    return { ...input.defaults, ...options, tgt };
  };
  return {
    translateText: async (text, options) => translateText(engine, text, withDefaults(options)),
    translate: (segments, options) => translateSegments(engine, segments, withDefaults(options)),
    collectTranslation: async (segments, options) =>
      collectTranslation(engine, segments, withDefaults(options)),
  };
}

function createRuntimeEngine(
  runtime: LlamaRuntime,
  cache: { store: TranslationCacheStore; modelId: string } | undefined,
): Engine {
  const engine = new SakuttoTranslationEngine(runtime, {
    contextTokens:
      runtime.backend === 'webgpu' || runtime.parallel > 1
        ? WEBGPU_CONTEXT_PER_SLOT
        : CONTEXT_TOKENS,
  });
  return cache
    ? new CachingEngine(
        engine,
        new TranslationCache(cache.store, { refreshOnHit: false, l1MaxEntries: 0 }),
        cache.modelId,
        runtime.backend,
      )
    : engine;
}
