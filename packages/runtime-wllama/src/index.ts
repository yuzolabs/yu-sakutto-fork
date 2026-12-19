import { isEngineError } from '@sakutto/core/errors';
import { cpuFallback, selectBackend } from '@sakutto/core/runtime';
import type { LlamaRuntime } from '@sakutto/core';
import { isSameOriginAssetUrl, WLLAMA_ASSET_DIRECTORY } from './assets';
import { createWllama } from './client';
import type { WllamaConfig } from './module';
import { loadWllamaRuntime } from './runtime';

export interface WllamaRuntimeOptions {
  assetBase?: string | URL;
  backend?: 'auto' | 'cpu-wasm' | 'webgpu';
}

export async function createWllamaRuntime(
  file: Blob,
  { assetBase = `/${WLLAMA_ASSET_DIRECTORY}/`, backend = 'auto' }: WllamaRuntimeOptions = {},
): Promise<LlamaRuntime> {
  const location = globalThis.location?.href;
  if (!location) throw new Error('The wllama runtime requires a browser origin.');
  const directory = new URL(assetBase, location);
  if (!isSameOriginAssetUrl(directory.href, location)) {
    throw new Error('The wllama asset directory must be on the current origin.');
  }
  directory.pathname = directory.pathname.replace(/\/?$/u, '/');
  const probe = {
    hardwareConcurrency: globalThis.navigator?.hardwareConcurrency ?? 1,
    sharedMemory: globalThis.crossOriginIsolated === true,
    webgpu: backend === 'webgpu' || (backend === 'auto' && Boolean(globalThis.navigator?.gpu)),
  };
  const selection = selectBackend(probe);
  const factory = (config: WllamaConfig) =>
    createWllama({
      ...config,
      trustedBase: location,
      getUrl: (path) => new URL(path.slice(WLLAMA_ASSET_DIRECTORY.length + 1), directory).href,
    });
  try {
    return await loadWllamaRuntime(file, selection, factory);
  } catch (error) {
    const fallback = backend === 'auto' && cpuFallback(selection);
    if (
      fallback &&
      isEngineError(error) &&
      ['gpu-unavailable', 'model-load-failed'].includes(error.code)
    ) {
      return loadWllamaRuntime(file, fallback, factory);
    }
    throw error;
  }
}
