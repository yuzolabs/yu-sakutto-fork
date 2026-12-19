import { createServer } from 'node:http';
import process from 'node:process';
import { createLocalServerTranslator } from '@sakutto/core/server';

const port = Number(process.env.PORT ?? 4174);
const translator = createLocalServerTranslator(
  {
    baseUrl: process.env.PFML3_URL ?? 'http://127.0.0.1:8080/v1',
    model: process.env.PFML3_MODEL ?? '',
    apiKey: '',
    timeoutMs: 120_000,
    allowRemote: false,
    parallel: 1,
  },
  { src: 'ja', tgt: 'en' },
);

function reply(response, status, data) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=UTF-8' });
  response.end(JSON.stringify(data));
}

createServer(async (request, response) => {
  if (request.method !== 'POST' || request.url !== '/translate') {
    reply(response, 404, { error: 'POST JSON to /translate' });
    return;
  }
  if (request.headers.origin !== undefined) {
    reply(response, 403, { error: 'Browser-origin requests are not accepted' });
    return;
  }
  const mediaType = request.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase();
  if (mediaType !== 'application/json') {
    reply(response, 415, { error: 'Content-Type must be application/json' });
    return;
  }
  const controller = new AbortController();
  response.once('close', () => controller.abort());
  let body = '';
  request.setEncoding('utf8');
  try {
    for await (const chunk of request) {
      body += chunk;
      if (body.length > 16_384) {
        reply(response, 413, { error: 'Request body is too large' });
        return;
      }
    }
    let input;
    try {
      input = JSON.parse(body);
    } catch {
      reply(response, 400, { error: 'Expected JSON: { "text": "…" }' });
      return;
    }
    if (typeof input?.text !== 'string' || !input.text.trim()) {
      reply(response, 400, { error: 'Expected a nonempty text string' });
      return;
    }
    const translation = await translator.translateText(input.text, { signal: controller.signal });
    reply(response, 200, { translation });
  } catch {
    if (!response.destroyed) reply(response, 502, { error: 'Local translation failed' });
  }
}).listen(port, '127.0.0.1', () => {
  console.log(`Sakutto example: http://127.0.0.1:${port}/translate`);
});
