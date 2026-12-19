import { describe, expect, it, vi } from 'vitest';
import { SakuttoTranslationEngine } from './engine';
import type { CompletionRequest, LlamaRuntime } from './runtime';
import { budgetTokens, completionTokenBudget } from '../text/tokens';
import type { TranslateOptions, TranslationChunk } from '../types';

class TokenizingRuntime implements LlamaRuntime {
  readonly backend = 'cpu-wasm' as const;
  readonly threads = 1;
  readonly parallel = 1;
  readonly requests: CompletionRequest[] = [];
  readonly tokenize = vi.fn<(text: string) => Promise<number>>(async () => 20);
  output = '訳';
  disposed = false;

  async complete(request: CompletionRequest): Promise<{ hitMaxTokens: boolean }> {
    this.requests.push(request);
    request.onToken(this.output);
    return { hitMaxTokens: false };
  }

  async dispose(): Promise<void> {
    this.disposed = true;
  }
}

function options(overrides: Partial<TranslateOptions> = {}): TranslateOptions {
  return {
    tgt: 'ja',
    form: 'polite',
    priority: 10,
    signal: new AbortController().signal,
    ...overrides,
  };
}

async function collectChunks(
  iterable: AsyncIterable<TranslationChunk>,
): Promise<TranslationChunk[]> {
  const chunks: TranslationChunk[] = [];
  for await (const chunk of iterable) chunks.push(chunk);
  return chunks;
}

describe('SakuttoTranslationEngine token counting', () => {
  it('does not call the tokenizer for a normal-sized prompt', async () => {
    const runtime = new TokenizingRuntime();
    const engine = new SakuttoTranslationEngine(runtime);

    const chunks = await collectChunks(engine.translate([{ id: 'a', text: 'Hello.' }], options()));

    expect(runtime.requests).toHaveLength(1);
    expect(runtime.tokenize).not.toHaveBeenCalled();
    expect(chunks.at(-1)?.final).toBe('訳');
  });

  it('keeps the conservative completion budget for digit and emoji text', async () => {
    const cases = [
      'Invoice total: $1,234.56 due 2026-12-07 at 09:45.',
      'The 🎉🎉🎉 party starts soon.',
    ];

    for (const text of cases) {
      const runtime = new TokenizingRuntime();
      const engine = new SakuttoTranslationEngine(runtime);

      await collectChunks(engine.translate([{ id: 'a', text }], options()));

      const expected = completionTokenBudget(text, undefined, 'ja');
      for (let counted = 1; counted <= budgetTokens(text); counted += 1) {
        expect(expected).toBeGreaterThanOrEqual(completionTokenBudget(text, counted, 'ja'));
      }
      expect(runtime.tokenize).not.toHaveBeenCalled();
      expect(runtime.requests[0]?.maxTokens).toBe(expected);
    }
  });

  it('uses the exact count when digits make the conservative prompt estimate large', async () => {
    const runtime = new TokenizingRuntime();
    runtime.output = '訳\n訳\n訳\n訳';
    const engine = new SakuttoTranslationEngine(runtime, { contextTokens: 128 });

    await collectChunks(
      engine.translate(
        [
          { id: 'a', text: '1'.repeat(20) },
          { id: 'b', text: '2'.repeat(20) },
          { id: 'c', text: '3'.repeat(20) },
          { id: 'd', text: '4'.repeat(20) },
        ],
        options(),
      ),
    );

    expect(runtime.requests).toHaveLength(1);
    expect(runtime.tokenize).toHaveBeenCalledTimes(1);
  });

  it('calls the tokenizer exactly once for a boundary-sized prompt', async () => {
    const runtime = new TokenizingRuntime();
    runtime.output = '訳\n訳\n訳';
    const engine = new SakuttoTranslationEngine(runtime, { contextTokens: 128 });

    const chunks = await collectChunks(
      engine.translate(
        [
          { id: 'a', text: 'x'.repeat(80) },
          { id: 'b', text: 'y'.repeat(80) },
          { id: 'c', text: 'z'.repeat(80) },
        ],
        options(),
      ),
    );

    expect(runtime.requests).toHaveLength(1);
    expect(runtime.tokenize).toHaveBeenCalledTimes(1);
    expect(runtime.tokenize).toHaveBeenCalledWith(runtime.requests[0]?.prompt);
    expect(chunks.filter((chunk) => chunk.final !== undefined)).toHaveLength(3);
  });
});
