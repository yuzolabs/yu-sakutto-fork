import { resolve } from 'node:path';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { defineConfig } from 'vitest/config';

// Some harnesses set GIT_CONFIG_COUNT without its matching GIT_CONFIG_KEY_0. Git then rejects
// every subprocess with "missing config key" before release/fixture tests reach the branch
// code. Drop only that incomplete command-line config block for the test process.
if (process.env.GIT_CONFIG_COUNT && !process.env.GIT_CONFIG_KEY_0) {
  delete process.env.GIT_CONFIG_COUNT;
  for (const key of Object.keys(process.env)) {
    if (/^GIT_CONFIG_(?:KEY|VALUE)_\d+$/u.test(key)) delete process.env[key];
  }
}

export default defineConfig({
  plugins: [
    svelte({
      configFile: false,
      dynamicCompileOptions: () => ({ generate: 'client' }),
    }),
  ],
  define: {
    __SAKUTTO_FAKE_ENGINE__: 'false',
  },
  resolve: {
    conditions: ['browser'],
    alias: {
      '@': resolve(import.meta.dirname, 'src'),
      // Root-level OCR tests mock the engine that @sakutto/ocr depends on.
      warpocr: resolve(import.meta.dirname, 'packages/ocr/node_modules/warpocr/dist/index.js'),
    },
  },
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts', 'packages/**/*.test.ts'],
    pool: 'threads',
  },
});
