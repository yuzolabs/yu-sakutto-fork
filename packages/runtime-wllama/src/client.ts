import { isSameOriginAssetUrl, resolveWllamaAssetUrls } from './assets';
import {
  loadWllamaModule,
  type Wllama,
  type WllamaConfig,
  type WllamaModuleLoader,
} from './module';

export interface CreateWllamaOptions extends WllamaConfig {
  trustedBase: string;
  getUrl: (path: string) => string;
  loadModule?: WllamaModuleLoader;
}

export async function createWllama(options: CreateWllamaOptions): Promise<Wllama> {
  const { trustedBase, getUrl, loadModule = loadWllamaModule, ...config } = options;

  const urls = resolveWllamaAssetUrls(getUrl);
  for (const url of Object.values(urls)) {
    if (!isSameOriginAssetUrl(url, trustedBase)) {
      throw new Error(`Refusing to load a wllama asset outside the trusted origin: ${url}`);
    }
  }
  const { Wllama: WllamaConstructor } = await loadModule(urls.library);

  return new WllamaConstructor(
    {
      default: urls.wasm,
      'wllama.worker.js': urls.worker,
      'wllama.module.js': urls.module,
      'wllama.pthread.js': urls.pthread,
      'wllama.compat.js': urls.compatModule,
      'wllama.compat.pthread.js': urls.compatPthread,
      'wllama.compat.wasm': urls.compatWasm,
    },
    config,
  );
}
