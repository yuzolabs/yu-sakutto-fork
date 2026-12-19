import type { BackendKind, BackendSelection } from './backend';

export interface CompletionRequest {
  prompt: string;
  maxTokens: number;
  signal: AbortSignal;
  onToken: (text: string) => void;
  /**
   * Run with no other completion beside it on this runtime, so a crash while it runs can only
   * be its own. Runtimes that run one completion at a time already do.
   */
  alone?: boolean;
  /**
   * Called once the completion has its slot on a running runtime, just before it reaches the
   * model. A request that fails without it never ran, so a crash it fails with is not its own.
   */
  onStart?: () => void;
}

/** Present when the runtime can tell how generation stopped. */
export interface CompletionResult {
  /** True when decoding stopped at maxTokens instead of EOS or a stop token. */
  hitMaxTokens?: boolean;
}

export interface LlamaRuntime {
  readonly backend: BackendKind;
  readonly threads: number;
  readonly parallel: number;
  /**
   * True once the runtime has stopped and cannot answer any more: the wasm aborted, the worker
   * threw, or the runtime was disposed. Every later call fails at once, so whoever holds it has
   * to load a new one.
   */
  readonly stopped?: boolean;
  complete(request: CompletionRequest): Promise<CompletionResult | void>;
  /** Real tokenizer length when the runtime can provide it (wllama `tokenize`). */
  tokenize?(text: string): Promise<number>;
  dispose(): Promise<void>;
}

export type RuntimeFactory = (file: Blob, selection: BackendSelection) => Promise<LlamaRuntime>;

/** Drops tokens that arrive after the caller cancelled or navigated away. */
export function forwardCompletionToken(
  signal: AbortSignal,
  text: string | undefined,
  onToken: (text: string) => void,
): void {
  if (signal.aborted || !text) return;
  onToken(text);
}
