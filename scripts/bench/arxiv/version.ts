import { execFileSync, spawn } from 'node:child_process';
import { access, cp, lstat, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { sha256 } from './cache.ts';
import type { Revision, Run } from './model.ts';

export const RELEASE_VERSION = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u;

export function releaseTag(version: string): string {
  if (!RELEASE_VERSION.test(version)) throw new Error(`Invalid release tag: ${version}`);
  return `v${version.replace(/^v/u, '')}`;
}

const git = (cwd: string, args: string[]): string =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  }).trim();

async function packageMetadata(root: string): Promise<{ version: string; packageManager: string }> {
  return JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
}

export function releaseVersions(root: string): string[] {
  return git(root, ['tag', '--list', 'v*', '--sort=-version:refname'])
    .split('\n')
    .filter((tag) => RELEASE_VERSION.test(tag));
}

export async function revisionOf(root: string, expectedTag?: string): Promise<Revision> {
  const { version } = await packageMetadata(root);
  const commit = git(root, ['rev-parse', 'HEAD']);
  const tag =
    expectedTag ??
    (git(root, ['tag', '--points-at', 'HEAD']).split('\n').includes(`v${version}`)
      ? `v${version}`
      : null);
  const branch = git(root, ['branch', '--show-current']) || null;
  return { version, tag, branch, commit, dirty: Boolean(git(root, ['status', '--porcelain'])) };
}

function run(
  command: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, stdio: 'inherit', windowsHide: true });
    child.once('error', reject);
    child.once('close', (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`${args.join(' ')} exited with ${code ?? signal}`));
    });
  });
}

function packageManager(): { command: string; prefix: string[] } {
  const entry = process.env['SAKUTTO_ARXIV_PNPM'] ?? process.env['npm_execpath'];
  if (entry && isAbsolute(entry) && /(?:pnpm|corepack)(?:[-./\\]|$)/iu.test(entry)) {
    if (/\.(?:mjs|cjs|js)$/iu.test(entry)) return { command: process.execPath, prefix: [entry] };
    if (/\.exe$/iu.test(entry)) return { command: entry, prefix: [] };
  }
  if (process.platform === 'win32') {
    throw new Error(
      'Start with pnpm, or set SAKUTTO_ARXIV_PNPM to the absolute path of pnpm.mjs or pnpm.exe.',
    );
  }
  return { command: 'pnpm', prefix: [] };
}

export function pnpmVersion(root: string): string {
  const { command, prefix } = packageManager();
  return execFileSync(command, [...prefix, '--version'], {
    cwd: root,
    encoding: 'utf8',
    windowsHide: true,
  }).trim();
}

export async function removeReproduction(root: string, cache: string, name: string): Promise<void> {
  if (!/^v\d+\.\d+\.\d+-[a-z0-9]{6}$/iu.test(name))
    throw new Error('Choose a generated reproduction directory name.');
  const directory = join(cache, 'repro', name);
  const entry = await lstat(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (entry && !entry.isDirectory())
    throw new Error('Reproduction path is not a regular directory.');
  const registered = () =>
    git(root, ['worktree', 'list', '--porcelain', '-z'])
      .split('\0')
      .some(
        (line) => line.startsWith('worktree ') && resolve(line.slice(9)) === resolve(directory),
      );
  if (registered()) {
    try {
      git(root, ['worktree', 'remove', '--force', directory]);
    } catch (error) {
      // Git for Windows can unregister the worktree before an open file prevents deletion.
      if (registered()) throw error;
    }
  }
  await rm(directory, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
}

export async function checkoutRelease(
  root: string,
  cache: string,
  version: string,
  offline: boolean,
) {
  const tag = releaseTag(version);
  const ref = `refs/tags/${tag}`;
  let commit: string;
  try {
    commit = git(root, ['rev-parse', '--verify', `${ref}^{commit}`]);
  } catch {
    if (offline) throw new Error(`Release tag ${tag} is unavailable locally.`);
    const upstream = git(root, ['remote', 'get-url', 'upstream']);
    if (!/^https:\/\/github\.com\/jammaru\/sakutto(?:\.git)?$/u.test(upstream)) {
      throw new Error('The upstream remote must point to https://github.com/jammaru/sakutto.');
    }
    await run('git', ['fetch', '--no-tags', 'upstream', `${ref}:${ref}`], root);
    commit = git(root, ['rev-parse', '--verify', `${ref}^{commit}`]);
  }

  const metadata = JSON.parse(git(root, ['show', `${commit}:package.json`])) as {
    version: string;
    packageManager: string;
  };
  if (tag !== `v${metadata.version}`) throw new Error(`Tag ${tag} does not match package.json.`);
  if (`pnpm@${pnpmVersion(root)}` !== metadata.packageManager) {
    throw new Error(
      `Release ${tag} requires ${metadata.packageManager}. Start with that version of pnpm or set SAKUTTO_ARXIV_PNPM.`,
    );
  }
  const repro = join(cache, 'repro');
  await mkdir(repro, { recursive: true });
  const directory = await mkdtemp(join(repro, `${tag}-`));
  console.log(`Preparing ${tag} · ${commit}\n${directory}`);
  const cleanup = () => removeReproduction(root, cache, basename(directory));
  try {
    git(root, ['worktree', 'add', '--detach', directory, commit]);
    const wantedNode = (await readFile(join(directory, '.nvmrc'), 'utf8'))
      .trim()
      .replace(/^v/u, '');
    if (!process.versions.node.startsWith(`${wantedNode}.`)) {
      throw new Error(
        `Release ${tag} requires Node ${wantedNode}. Running ${process.versions.node}.`,
      );
    }
    const { command, prefix } = packageManager();
    await run(
      command,
      [...prefix, 'install', '--frozen-lockfile', ...(offline ? ['--offline'] : [])],
      directory,
    );
    await import(pathToFileURL(join(directory, 'scripts', 'bench', 'register-ts.mjs')).href);
    return {
      directory,
      tag,
      cleanup,
    };
  } catch (error) {
    await cleanup().catch((error: unknown) => console.warn(error));
    throw error;
  }
}

export async function lockfileHash(root: string): Promise<string> {
  return sha256(await readFile(join(root, 'pnpm-lock.yaml')));
}

async function checkWllamaPins(root: string, directory: string): Promise<void> {
  const manifest = JSON.parse(await readFile(join(directory, 'wllama-build.json'), 'utf8')) as {
    wllama?: { repository: string; commit: string };
    llamaCpp?: { commit: string };
    emscripten?: { tag: string };
    dawn?: { tag: string };
  };
  const pins = (await import(
    pathToFileURL(join(root, 'scripts', 'wllama', 'pins.ts')).href
  )) as typeof import('../../wllama/pins');
  if (
    manifest.wllama?.repository !== pins.WLLAMA_REPOSITORY ||
    manifest.wllama?.commit !== pins.WLLAMA_COMMIT ||
    manifest.llamaCpp?.commit !== pins.LLAMA_CPP_COMMIT ||
    ![pins.EMSDK_TAG, `${pins.EMSDK_TAG}-arm64`].includes(manifest.emscripten?.tag ?? '') ||
    manifest.dawn?.tag !== pins.DAWN_TAG
  ) {
    throw new Error('Cached wllama WASM does not match this release’s pinned inputs.');
  }
}

export async function buildExtension(
  root: string,
  fake: boolean,
  version: string,
): Promise<NonNullable<Run['build']>> {
  const { command, prefix } = packageManager();
  const env = { ...process.env };
  delete env['SAKUTTO_FAKE_ENGINE'];
  delete env['SAKUTTO_E2E_REAL'];
  const nodeScript = (name: string) => run(process.execPath, [`scripts/${name}`], root, env);
  const wllama = join(root, 'vendor', 'wllama', 'dist');
  let wllamaHash = null;
  if (fake) {
    env['SAKUTTO_FAKE_ENGINE'] = '1';
    for (const script of [
      'sync-licenses.mjs',
      'sync-pdfjs.mjs',
      'sync-export-font.mjs',
      'sync-ocr-runtime.mjs',
    ]) {
      await nodeScript(script);
    }
    await run(command, [...prefix, 'exec', 'wxt', 'build'], root, env);
  } else {
    const cache = env['SAKUTTO_ARXIV_WLLAMA_CACHE'];
    if (cache) {
      const publicWllama = join(root, 'public', 'vendor', 'wllama');
      await mkdir(dirname(wllama), { recursive: true });
      await mkdir(dirname(publicWllama), { recursive: true });
      await cp(cache, wllama, { recursive: true });
      await cp(cache, publicWllama, { recursive: true });
    }
    try {
      await access(join(wllama, 'wllama-build.json'));
      await checkWllamaPins(root, wllama);
      await nodeScript('verify-wllama.mjs');
    } catch (error) {
      console.log(error instanceof Error ? error.message : String(error));
      console.log('Building the selected release’s wllama WASM. This requires Docker.');
      await run(command, [...prefix, 'build:wllama'], root, env);
    }
    await run(command, [...prefix, 'build'], root, env);
    wllamaHash = sha256(await readFile(join(wllama, 'wllama-build.json')));
  }
  const dir = join(root, '.output', 'chrome-mv3');
  const manifest = JSON.parse(await readFile(join(dir, 'manifest.json'), 'utf8')) as {
    version: string;
  };
  if (manifest.version !== version)
    throw new Error(`Extension manifest version ${manifest.version} != ${version}`);
  console.log(`Built extension: ${dir}`);
  return {
    mode: fake ? 'fake' : 'standard',
    version: manifest.version,
    wllamaHash,
    ...(fake ? {} : { directory: basename(root) }),
  };
}
