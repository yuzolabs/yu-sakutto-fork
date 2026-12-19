import { SakuttoTranslationEngine } from './engine/in-browser/engine';
import type { LocalServerConfig, LocalServerFetch } from './engine/local-server/client';
import { LocalServerRuntime } from './engine/local-server/runtime';
import { createTranslator, type SakuttoTranslateOptions, type SakuttoTranslator } from './facade';

export type LocalServerConfigSource = LocalServerConfig | (() => LocalServerConfig);

/**
 * Creates the optimized Sakutto translation engine on an OpenAI-compatible local server.
 * The server must accept PFML3 completion prompts; mlx-lm and LM Studio presets are in
 * `LOCAL_SERVER_PRESETS`.
 */
export function createLocalServerEngine(
  config: LocalServerConfigSource,
  fetchImpl?: LocalServerFetch,
): SakuttoTranslationEngine {
  const readConfig = typeof config === 'function' ? config : () => config;
  return new SakuttoTranslationEngine(new LocalServerRuntime(readConfig, fetchImpl, true));
}

/** One-call convenience facade for backend/server-side translation use. */
export function createLocalServerTranslator(
  config: LocalServerConfigSource,
  defaults: Partial<Omit<SakuttoTranslateOptions, 'tgt'>> & Pick<SakuttoTranslateOptions, 'tgt'>,
  fetchImpl?: LocalServerFetch,
): SakuttoTranslator<true> {
  return createTranslator({ engine: createLocalServerEngine(config, fetchImpl), defaults });
}

export type { LocalServerConfig, LocalServerFetch } from './engine/local-server/client';
export { LOCAL_SERVER_PRESETS } from './engine/local-server/url';
