import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { LocalServerRuntime } from '@sakutto/core/engine/local-server/runtime';
import {
  noRedirectFetch,
  testLocalServer,
  type LocalServerConfig,
} from '@/engine/local-server/client';

const reached: string[] = [];
let target: Server;
let configured: Server;

function listen(server: Server, host: string): Promise<void> {
  return new Promise((resolve) => server.listen(0, host, resolve));
}

function port(server: Server): number {
  return (server.address() as AddressInfo).port;
}

beforeAll(async () => {
  target = createServer((request, response) => {
    reached.push(request.url ?? '');
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end('{"data":[],"choices":[{"text":"x","finish_reason":"stop"}]}');
  });
  await listen(target, '127.0.0.1');
  configured = createServer((request, response) => {
    response.writeHead(307, {
      location: `http://127.0.0.1:${String(port(target))}${request.url ?? ''}`,
    });
    response.end();
  });
  await listen(configured, '127.0.0.1');
});

afterAll(() => {
  target.close();
  configured.close();
});

beforeEach(() => {
  reached.length = 0;
});

function config(allowRemote: boolean): LocalServerConfig {
  return {
    baseUrl: `http://127.0.0.1:${String(port(configured))}/v1`,
    model: '',
    apiKey: '',
    timeoutMs: 5000,
    allowRemote,
    parallel: 1,
  };
}

describe('local server redirects', () => {
  it.each([false, true])('never sends page text on (allowRemote %s)', async (allowRemote) => {
    const runtime = new LocalServerRuntime(() => config(allowRemote), noRedirectFetch);
    await expect(
      runtime.complete({
        prompt: 'private page text',
        maxTokens: 4,
        signal: new AbortController().signal,
        onToken: () => undefined,
      }),
    ).rejects.toThrow();
    expect(reached).toEqual([]);
  });

  it('does not follow them from the connection test', async () => {
    const result = await testLocalServer(config(false), noRedirectFetch);
    expect(result.ok).toBe(false);
    expect(reached).toEqual([]);
  });

  it('is what the engine host and Settings use', () => {
    const source = (path: string): string =>
      readFileSync(new URL(`../src/${path}`, import.meta.url), 'utf8');
    expect(source('engine/offscreen/host.ts')).toContain(
      'new LocalServerRuntime(() => this.localConfig, noRedirectFetch)',
    );
    expect(source('ui/LocalServerSettings.svelte')).toMatch(
      /testLocalServer\([\s\S]*?noRedirectFetch,\s*\)/u,
    );
  });
});
