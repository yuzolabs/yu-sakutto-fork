import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import '../examples/node-server/server.mjs';

const { createServer, translateText } = vi.hoisted(() => ({
  createServer: vi.fn<(handler: Handler) => { listen: ReturnType<typeof vi.fn> }>(() => ({
    listen: vi.fn(),
  })),
  translateText: vi.fn(async () => 'Hello'),
}));
vi.mock('node:http', () => ({ createServer }));
vi.mock('@sakutto/core/server', () => ({
  createLocalServerTranslator: () => ({ translateText }),
}));

type Handler = (
  request: Readable & { method: string; url: string; headers: Record<string, string> },
  response: EventEmitter & { writeHead: ReturnType<typeof vi.fn>; end: ReturnType<typeof vi.fn> },
) => Promise<void>;
let handler: Handler;

beforeAll(() => {
  const call = createServer.mock.calls[0];
  if (!call) throw new Error('Expected the example to create an HTTP server');
  [handler] = call;
});

async function send(headers: Record<string, string>) {
  const request = Object.assign(Readable.from([JSON.stringify({ text: 'こんにちは' })]), {
    method: 'POST',
    url: '/translate',
    headers,
  });
  const response = Object.assign(new EventEmitter(), { writeHead: vi.fn(), end: vi.fn() });
  await handler(request, response);
  return response;
}

describe('Node example request guards', () => {
  it.each<[Record<string, string>, number]>([
    [{ origin: 'https://unrelated.example', 'content-type': 'application/json' }, 403],
    [{ 'content-type': 'text/plain' }, 415],
    [{}, 415],
  ])('rejects unsupported headers %j without invoking the translator', async (headers, status) => {
    translateText.mockClear();
    const response = await send(headers);
    expect(response.writeHead).toHaveBeenCalledWith(status, expect.anything());
    expect(translateText).not.toHaveBeenCalled();
  });

  it('accepts JSON with a charset parameter from a CLI client', async () => {
    const response = await send({ 'content-type': 'application/json; charset=UTF-8' });
    expect(response.writeHead).toHaveBeenCalledWith(200, expect.anything());
    expect(response.end).toHaveBeenCalledWith(JSON.stringify({ translation: 'Hello' }));
  });
});
