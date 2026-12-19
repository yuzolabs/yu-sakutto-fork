import type { CompletionRequest, LlamaRuntime } from '../in-browser/runtime';
import {
  completeOnServer,
  createLocalServerTransportState,
  type LocalServerConfig,
  type LocalServerFetch,
  type LocalServerTransportState,
} from './client';

export class LocalServerRuntime implements LlamaRuntime {
  readonly backend = 'local-server' as const;
  readonly threads = 1;
  private readonly transportState: LocalServerTransportState = createLocalServerTransportState();

  constructor(
    private readonly config: () => LocalServerConfig,
    private readonly fetchImpl: LocalServerFetch = fetch,
    private readonly rejectLoopbackRedirects = false,
  ) {}

  get parallel(): number {
    return Math.max(1, this.config().parallel);
  }

  async complete(request: CompletionRequest): Promise<void> {
    await completeOnServer(
      this.config(),
      request,
      this.fetchImpl,
      this.rejectLoopbackRedirects,
      this.transportState,
    );
  }

  async dispose(): Promise<void> {
    // HTTP sessions are per request.
  }
}
