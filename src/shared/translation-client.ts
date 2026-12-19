import { browser } from 'wxt/browser';
import { EngineError, isAbortError } from '@sakutto/core/engine/errors';
import {
  TRANSLATION_PORT,
  errorFromPayload,
  isTranslationServerMessage,
  serializeTranslateOptions,
  type TranslationClientMessage,
} from '@/engine/offscreen/protocol';
import { ChunkStream } from '@sakutto/core/engine/queue/chunk-stream';
import { trackContentPort } from './content-port-lifecycle';
import { bindPortDisconnectCleanup, readRuntimeLastError } from './runtime-last-error';
import type {
  TranslateOptions,
  TranslateSegment,
  TranslationChunk,
} from '@sakutto/core/engine/types';

/** Silence window before probing whether the background worker is still alive. */
export const TRANSLATION_PORT_SILENCE_MS = 6_000;
/** Time to wait for a ping reply before declaring the translation port dead. */
export const TRANSLATION_PORT_PONG_TIMEOUT_MS = 5_000;

export interface TranslationPortTiming {
  silenceMs?: number;
  pongTimeoutMs?: number;
}

type RuntimePort = ReturnType<typeof browser.runtime.connect>;

interface TranslationConnection {
  port: RuntimePort;
  requests: Map<string, TranslationRequestState>;
  untrack: () => void;
}

interface TranslationRequestState {
  requestId: string;
  connection: TranslationConnection;
  stream: ChunkStream<TranslationChunk>;
  silenceMs: number;
  pongTimeoutMs: number;
  closed: boolean;
  lastActivityAt: number;
  pingSentAt: number | null;
  watchdogTimer: ReturnType<typeof setTimeout> | null;
}

let activeConnection: TranslationConnection | null = null;

function clearWatchdog(state: TranslationRequestState): void {
  if (state.watchdogTimer !== null) {
    clearTimeout(state.watchdogTimer);
    state.watchdogTimer = null;
  }
}

function closeRequest(state: TranslationRequestState): void {
  state.closed = true;
  clearWatchdog(state);
}

function failRequest(state: TranslationRequestState, error: EngineError): void {
  if (state.closed) return;
  closeRequest(state);
  state.stream.fail(error);
}

function dropConnection(
  connection: TranslationConnection,
  message: string,
  disconnect: boolean,
): void {
  if (activeConnection === connection) activeConnection = null;
  connection.untrack();
  const error = new EngineError('offscreen-unavailable', message);
  for (const state of connection.requests.values()) failRequest(state, error);
  connection.requests.clear();

  if (!disconnect) return;
  try {
    connection.port.disconnect();
  } catch {
    readRuntimeLastError();
    // Already disconnected.
  }
}

function connectionError(cause: unknown): EngineError {
  return new EngineError('offscreen-unavailable', 'The translation connection failed.', {
    cause,
  });
}

function handleConnectionMessage(connection: TranslationConnection, message: unknown): void {
  if (!isTranslationServerMessage(message)) return;
  const state = connection.requests.get(message.requestId);
  if (!state || state.closed) return;

  if (message.type === 'pong' || message.type === 'chunk') {
    state.lastActivityAt = Date.now();
    state.pingSentAt = null;
  }

  if (message.type === 'pong') return;

  if (message.type === 'chunk') {
    state.stream.push(message.chunk);
    return;
  }

  closeRequest(state);
  connection.requests.delete(message.requestId);
  if (message.type === 'done') state.stream.end();
  else state.stream.fail(errorFromPayload(message.error));
}

function scheduleWatchdog(state: TranslationRequestState): void {
  if (state.closed || state.watchdogTimer !== null) return;

  const now = Date.now();
  let dueAt = state.lastActivityAt + state.silenceMs;
  if (state.pingSentAt !== null) {
    dueAt = Math.min(dueAt, state.pingSentAt + state.pongTimeoutMs);
  }

  state.watchdogTimer = setTimeout(
    () => {
      state.watchdogTimer = null;
      checkWatchdog(state);
    },
    Math.max(0, dueAt - now),
  );
}

function failConnection(state: TranslationRequestState, message: string): void {
  if (state.closed) return;
  closeRequest(state);
  state.stream.fail(new EngineError('offscreen-unavailable', message));
  dropConnection(state.connection, message, true);
}

function sendPing(state: TranslationRequestState): void {
  if (state.closed) return;
  state.pingSentAt = Date.now();
  try {
    state.connection.port.postMessage({
      type: 'ping',
      requestId: state.requestId,
    } satisfies TranslationClientMessage);
    readRuntimeLastError();
  } catch {
    readRuntimeLastError();
    failConnection(state, 'The translation worker stopped responding.');
  }
}

function checkWatchdog(state: TranslationRequestState): void {
  if (state.closed) return;

  const now = Date.now();
  if (state.pingSentAt !== null) {
    if (now - state.pingSentAt >= state.pongTimeoutMs) {
      failConnection(state, 'The translation worker stopped responding.');
      return;
    }
  } else if (now - state.lastActivityAt >= state.silenceMs) {
    sendPing(state);
  }

  scheduleWatchdog(state);
}

function openConnection(): TranslationConnection {
  const port = browser.runtime.connect({ name: TRANSLATION_PORT });
  const connection: TranslationConnection = {
    port,
    requests: new Map(),
    untrack: () => undefined,
  };
  connection.untrack = trackContentPort(port, () => {
    // Content-side disconnects do not necessarily fire the port's own onDisconnect event
    // before BFCache freezes the page, so drop the shared connection synchronously here.
    dropConnection(connection, 'The translation connection closed.', false);
  });
  port.onMessage.addListener((message: unknown) => {
    handleConnectionMessage(connection, message);
  });
  bindPortDisconnectCleanup(port, () => {
    dropConnection(connection, 'The translation connection closed.', false);
  });
  activeConnection = connection;
  return connection;
}

function translationConnection(): TranslationConnection {
  if (activeConnection) return activeConnection;
  return openConnection();
}

/** Test hook for the module-scoped port shared by every translation in one context. */
export function resetTranslationPortForTests(): void {
  if (!activeConnection) return;
  dropConnection(activeConnection, 'The translation connection closed.', true);
}

/**
 * Streams a translation batch through the background broker. Every batch in this extension
 * context shares one persistent port; the broker multiplexes requests by requestId.
 */
export async function* translateViaBackground(
  segments: readonly TranslateSegment[],
  options: TranslateOptions,
  timing: TranslationPortTiming = {},
): AsyncGenerator<TranslationChunk> {
  if (options.signal.aborted || segments.length === 0) return;

  const silenceMs = timing.silenceMs ?? TRANSLATION_PORT_SILENCE_MS;
  const pongTimeoutMs = timing.pongTimeoutMs ?? TRANSLATION_PORT_PONG_TIMEOUT_MS;
  const requestId = crypto.randomUUID();
  let connection: TranslationConnection;
  try {
    connection = translationConnection();
  } catch (error) {
    if (options.signal.aborted) return;
    throw connectionError(error);
  }

  const state: TranslationRequestState = {
    requestId,
    connection,
    stream: new ChunkStream<TranslationChunk>(),
    silenceMs,
    pongTimeoutMs,
    closed: false,
    lastActivityAt: Date.now(),
    pingSentAt: null,
    watchdogTimer: null,
  };
  connection.requests.set(requestId, state);

  const postCancel = (): void => {
    try {
      connection.port.postMessage({ type: 'cancel', requestId } satisfies TranslationClientMessage);
    } catch {
      readRuntimeLastError();
      // The port is already gone.
    }
  };

  const cancel = (): void => {
    if (state.closed) return;
    closeRequest(state);
    postCancel();
    state.stream.end();
  };
  options.signal.addEventListener('abort', cancel, { once: true });

  try {
    scheduleWatchdog(state);
    try {
      connection.port.postMessage({
        type: 'start',
        requestId,
        segments: segments.map((segment) => ({ ...segment })),
        options: serializeTranslateOptions(options),
      } satisfies TranslationClientMessage);
      readRuntimeLastError();
    } catch (error) {
      readRuntimeLastError();
      dropConnection(connection, 'The translation connection closed.', true);
      throw error;
    }

    for await (const chunk of state.stream) yield chunk;
  } catch (error) {
    if (options.signal.aborted) return;
    if (isAbortError(error)) throw error;
    throw error instanceof EngineError ? error : connectionError(error);
  } finally {
    const cancellationNeeded = !state.closed;
    closeRequest(state);
    connection.requests.delete(requestId);
    options.signal.removeEventListener('abort', cancel);
    if (cancellationNeeded) postCancel();
  }
}
