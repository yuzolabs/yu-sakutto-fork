import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { PAPER_ID } from './cache.ts';
import { errorText, type Paper, type Run } from './model.ts';
import { renderReport } from './report.ts';
import { RELEASE_VERSION, releaseTag, releaseVersions } from './version.ts';

type Job = { active: boolean; log: string; report?: string; error?: string };
const reportRoute = /^\/reports\/([a-f0-9-]{36})\/(index\.html|browser\.png)$/u;
const pdfRoute = /^\/pdfs\/([A-Za-z0-9._-]+\.(?:pdf|png))$/u;
type Reproduction = {
  version: string;
  id: string;
  page: number;
  mode: 'layout' | 'build' | 'browser';
  hash?: string;
  source: string;
};

async function readRequest(request: IncomingMessage): Promise<Reproduction> {
  let body = '';
  for await (const chunk of request) {
    body += String(chunk);
    if (body.length > 2048) throw new Error('Request body is too large.');
  }
  const value = JSON.parse(body) as Reproduction;
  if (
    !value ||
    typeof value.version !== 'string' ||
    !RELEASE_VERSION.test(value.version) ||
    typeof value.id !== 'string' ||
    !PAPER_ID.test(value.id) ||
    !Number.isSafeInteger(value.page) ||
    value.page < 1 ||
    !['layout', 'build', 'browser'].includes(value.mode) ||
    typeof value.source !== 'string' ||
    !(value.source === '/' || reportRoute.exec(value.source)?.[2] === 'index.html') ||
    (value.hash != null && (typeof value.hash !== 'string' || !/^[a-f0-9]{64}$/u.test(value.hash)))
  ) {
    throw new Error('Invalid version, paper, page, checksum or reproduction mode.');
  }
  return value;
}

async function readDashboard(directory: string) {
  return JSON.parse(await readFile(join(directory, 'result.json'), 'utf8')) as Run;
}

const send = (response: ServerResponse, code: number, data: unknown) => {
  response
    .writeHead(code, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    })
    .end(JSON.stringify(data));
};

export async function serveDashboard(
  root: string,
  cache: string,
  output: string,
  papers: Paper[],
): Promise<void> {
  const token = randomBytes(32).toString('hex');
  const versions = releaseVersions(root);
  const wanted = new Set(papers.map(({ id }) => id));
  const jobs = new Map<string, Job>();
  await readDashboard(output);
  let origin = '';
  const server = createServer((request, response) => {
    void handle(request, response).catch((error: unknown) => {
      if (response.headersSent) response.destroy();
      else send(response, 400, { error: errorText(error) });
    });
  });

  const reportDirectory = (path: string) => {
    const id = reportRoute.exec(path)?.[1];
    return id ? join(output, 'repro', id) : output;
  };

  async function handle(request: IncomingMessage, response: ServerResponse) {
    if (request.headers.host !== new URL(origin).host)
      return send(response, 403, { error: 'Invalid host.' });
    const method = request.method;
    const path = request.url ?? '/';
    const reportPath = reportRoute.exec(path);
    if (method === 'GET' && (path === '/' || reportPath?.[2] === 'index.html')) {
      const run = await readDashboard(reportDirectory(path));
      const html = await renderReport(run, { token, versions });
      response.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Frame-Options': 'DENY',
      });
      return response.end(html);
    }
    if (method === 'GET' && path === '/diff.html') {
      const file = await readFile(join(output, 'diff.html'));
      return response
        .writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
        .end(file);
    }
    if (method === 'GET' && (path === '/browser.png' || reportPath?.[2] === 'browser.png')) {
      const file = await readFile(join(reportDirectory(path), 'browser.png'));
      return response.writeHead(200, { 'Content-Type': 'image/png' }).end(file);
    }
    const pdfName = pdfRoute.exec(path)?.[1];
    if (method === 'GET' && pdfName && !pdfName.includes('..')) {
      const file = await readFile(join(output, 'pdfs', pdfName));
      const contentType = pdfName.endsWith('.png') ? 'image/png' : 'application/pdf';
      return response.writeHead(200, { 'Content-Type': contentType }).end(file);
    }
    if (request.headers['x-sakutto-token'] !== token)
      return send(response, 403, { error: 'Invalid session token.' });
    const jobId = /^\/api\/jobs\/([a-f0-9-]{36})$/u.exec(path)?.[1];
    if (method === 'GET' && jobId) {
      const job = jobs.get(jobId);
      return job ? send(response, 200, job) : send(response, 404, { error: 'Unknown job.' });
    }
    if (method !== 'POST' || path !== '/api/reproduce')
      return send(response, 404, { error: 'Unknown endpoint.' });
    if (
      request.headers.origin !== origin ||
      request.headers['content-type'] !== 'application/json'
    ) {
      return send(response, 403, { error: 'Cross-origin job request.' });
    }
    const data = await readRequest(request);
    const tag = releaseTag(data.version);
    if (!wanted.has(data.id) || !versions.includes(tag)) {
      return send(response, 400, {
        error: 'Choose a paper in the corpus and an available release tag.',
      });
    }
    if ([...jobs.values()].some((job) => job.active))
      return send(response, 409, { error: 'A reproduction is already running.' });
    const id = randomUUID();
    const job: Job = { active: true, log: '' };
    jobs.set(id, job);
    const directory = join(output, 'repro', id);
    const args = [
      ...process.execArgv,
      join(root, 'scripts', 'bench', 'pdf-arxiv.ts'),
      '--sakutto-version',
      tag,
      '--ids',
      data.id,
      '--page',
      String(data.page),
      '--cache-dir',
      cache,
      '--out-dir',
      directory,
      '--baseline',
      join(reportDirectory(data.source), 'result.json'),
    ];
    if (data.hash) args.push('--expect-pdf-sha256', data.hash);
    if (data.mode !== 'layout')
      args.push(data.mode === 'browser' ? '--browser-repro' : '--build-extension');
    const child = spawn(process.execPath, args, {
      cwd: root,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const log = (chunk: Buffer) => {
      job.log = (job.log + chunk.toString()).slice(-32_000);
    };
    child.stdout.on('data', log);
    child.stderr.on('data', log);
    child.once('error', (error) => {
      job.error = error.message;
      job.active = false;
    });
    child.once('close', (code) => {
      void readFile(join(directory, 'result.json'))
        .then(() => {
          job.report = `/reports/${id}/index.html`;
        })
        .catch(() => undefined)
        .finally(() => {
          if (code !== 0) job.error ??= `Reproduction exited with code ${code}.`;
          job.active = false;
        });
    });
    return send(response, 202, { job: id });
  }

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Dashboard server has no TCP port');
  origin = `http://127.0.0.1:${address.port}`;
  console.log(`Dashboard: ${origin}\nPress Ctrl+C to stop.`);
}
