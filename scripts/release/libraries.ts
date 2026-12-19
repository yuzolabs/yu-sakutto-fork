import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  ReleaseError,
  assertMainAndClean,
  compareVersions,
  formatVersion,
  parseVersion,
  readPackageVersion,
} from './plan.ts';

export const LIBRARY_PACKAGE_NAMES = ['core', 'models', 'runtime-wllama', 'ocr', 'pdf'] as const;

export const LIBRARY_TAG_PREFIX = 'libs-v';

export const USAGE = 'Usage: pnpm release:libraries [tag|check] [--tag libs-vX.Y.Z]';

export interface LibraryTagResult {
  version: string;
  tag: string;
  pushCommand: string;
}

export function libraryVersion(root: string): string {
  const versions = LIBRARY_PACKAGE_NAMES.map((name) => {
    const relativePath = `packages/${name}/package.json`;
    return {
      relativePath,
      version: readPackageVersion(readRequired(join(root, relativePath), relativePath)),
    };
  });
  const first = versions[0];
  if (first === undefined) throw new ReleaseError('no library packages are configured');
  const different = versions.find((entry) => entry.version !== first.version);
  if (different !== undefined) {
    throw new ReleaseError(
      `Library packages must share one version: ${first.relativePath} is ${first.version}, ${different.relativePath} is ${different.version}.`,
    );
  }
  return first.version;
}

export function libraryTag(version: string): string {
  return `${LIBRARY_TAG_PREFIX}${formatVersion(parseVersion(version))}`;
}

export function versionFromLibraryTag(tag: string): string | null {
  if (!tag.startsWith(LIBRARY_TAG_PREFIX)) return null;
  try {
    return formatVersion(parseVersion(tag.slice(LIBRARY_TAG_PREFIX.length)));
  } catch (error) {
    if (error instanceof ReleaseError) return null;
    throw error;
  }
}

export function pendingChangesets(root: string): string[] {
  const directory = join(root, '.changeset');
  if (!existsSync(directory)) throw new ReleaseError('.changeset directory is missing');
  return readdirSync(directory)
    .filter((name) => name.endsWith('.md') && name !== 'README.md')
    .sort();
}

export function createLibraryTag(options: { root: string }): LibraryTagResult {
  const branch = git(options.root, ['branch', '--show-current']).trim();
  const status = git(options.root, ['status', '--porcelain', '--untracked-files=all']);
  assertMainAndClean(branch, status);

  const pending = pendingChangesets(options.root);
  if (pending.length > 0) {
    throw new ReleaseError(
      `Refusing to tag the libraries while changesets are pending: ${pending.join(', ')}. Run pnpm changeset version first.`,
    );
  }

  const version = libraryVersion(options.root);
  const tag = libraryTag(version);
  if (tagExists(options.root, tag)) throw new ReleaseError(`Tag ${tag} already exists.`);

  const previousTag = latestLibraryTag(options.root);
  if (previousTag !== null) {
    const previousVersion = versionFromLibraryTag(previousTag);
    if (
      previousVersion !== null &&
      compareVersions(parseVersion(version), parseVersion(previousVersion)) <= 0
    ) {
      throw new ReleaseError(
        `Refusing to tag ${version} because ${previousTag} is already the newest merged library tag.`,
      );
    }
  }

  git(options.root, ['tag', '-a', tag, '-m', tag]);
  return { version, tag, pushCommand: `git push --atomic origin main ${tag}` };
}

export function assertTagMergedToMain(options: { root: string; tag: string }): void {
  const tagCommit = resolveCommit(options.root, `refs/tags/${options.tag}`);
  if (tagCommit === null) {
    throw new ReleaseError(`Tag ${options.tag} does not exist. Fetch tags before publishing.`);
  }
  const mainCommit = resolveCommit(options.root, 'origin/main');
  if (mainCommit === null) {
    throw new ReleaseError(
      `Cannot check whether ${options.tag} is merged: origin/main is missing. Run git fetch origin main first.`,
    );
  }
  const result = spawnGit(options.root, ['merge-base', '--is-ancestor', tagCommit, mainCommit]);
  if (result.error) {
    const missing = (result.error as NodeJS.ErrnoException).code === 'ENOENT';
    throw new ReleaseError(missing ? 'git was not found on PATH' : result.error.message);
  }
  if (result.status === 1) {
    throw new ReleaseError(
      `Tag ${options.tag} (${tagCommit.slice(0, 12)}) is not an ancestor of origin/main. Refusing to publish an unmerged tag.`,
    );
  }
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || '').trim();
    throw new ReleaseError(
      detail || `git merge-base --is-ancestor ${tagCommit} origin/main failed`,
    );
  }
}

export function checkLibraryTag(options: { root: string; tag: string }): { version: string } {
  const version = libraryVersion(options.root);
  const expected = libraryTag(version);
  if (options.tag !== expected) {
    throw new ReleaseError(
      `tag ${options.tag} does not match the library package version ${version} (${expected})`,
    );
  }
  assertTagMergedToMain(options);
  return { version };
}

export function libraryTagReport(result: LibraryTagResult): string {
  return `Created ${result.tag} on main.
This command does not push. When you are ready, run:

${result.pushCommand}
`;
}

export function parseLibraryCommand(
  argv: readonly string[],
): { kind: 'tag' } | { kind: 'check'; tag: string | null } {
  const [command, ...rest] = argv;
  if (command === undefined || command === 'tag') {
    if (rest.length > 0) throw new ReleaseError(USAGE);
    return { kind: 'tag' };
  }
  if (command === 'check') {
    const tag = takeOption(rest, '--tag');
    if (tag.rest.length > 0) throw new ReleaseError(USAGE);
    return { kind: 'check', tag: tag.value };
  }
  throw new ReleaseError(USAGE);
}

function takeOption(
  args: readonly string[],
  name: string,
): { value: string | null; rest: string[] } {
  const index = args.indexOf(name);
  if (index < 0) return { value: null, rest: [...args] };
  const value = args[index + 1];
  if (value === undefined || value.startsWith('--')) {
    throw new ReleaseError(`missing value for ${name}`);
  }
  return { value, rest: [...args.slice(0, index), ...args.slice(index + 2)] };
}

function latestLibraryTag(root: string): string | null {
  let best: { version: string; tag: string } | null = null;
  for (const tag of git(root, ['tag', '--list', `${LIBRARY_TAG_PREFIX}*`, '--merged', 'HEAD'])
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)) {
    const version = versionFromLibraryTag(tag);
    if (version === null) continue;
    if (best === null || compareVersions(parseVersion(version), parseVersion(best.version)) > 0) {
      best = { version, tag };
    }
  }
  return best?.tag ?? null;
}

function tagExists(root: string, tag: string): boolean {
  return spawnGit(root, ['rev-parse', '--verify', '--quiet', `refs/tags/${tag}`]).status === 0;
}

function resolveCommit(root: string, ref: string): string | null {
  const result = spawnGit(root, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
  if (result.error) {
    const missing = (result.error as NodeJS.ErrnoException).code === 'ENOENT';
    throw new ReleaseError(missing ? 'git was not found on PATH' : result.error.message);
  }
  if (result.status !== 0) return null;
  return result.stdout.trim();
}

function readRequired(path: string, label: string): string {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new ReleaseError(`${label} is missing`);
    }
    throw error;
  }
}

function git(root: string, args: readonly string[]): string {
  const result = spawnGit(root, args);
  if (result.error) {
    const missing = (result.error as NodeJS.ErrnoException).code === 'ENOENT';
    throw new ReleaseError(missing ? 'git was not found on PATH' : result.error.message);
  }
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || '').trim();
    throw new ReleaseError(detail || `git ${args.join(' ')} failed`);
  }
  return result.stdout;
}

function spawnGit(root: string, args: readonly string[]) {
  return spawnSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 10 * 1024 * 1024,
    env: {
      ...process.env,
      GIT_PAGER: 'cat',
      GIT_TERMINAL_PROMPT: '0',
    },
  });
}

export function main(argv: readonly string[], env: NodeJS.ProcessEnv = process.env): void {
  try {
    const command = parseLibraryCommand(argv);
    const root = process.cwd();
    if (command.kind === 'tag') {
      process.stdout.write(libraryTagReport(createLibraryTag({ root })));
      return;
    }
    const tag = command.tag ?? env.GITHUB_REF_NAME ?? '';
    if (tag === '') {
      throw new ReleaseError('Pass --tag libs-vX.Y.Z or run this from a GitHub Actions tag.');
    }
    const checked = checkLibraryTag({ root, tag });
    process.stdout.write(`tag ${tag} matches @sakutto/* ${checked.version}\n`);
  } catch (error) {
    if (error instanceof ReleaseError) console.error(error.message);
    else console.error(error);
    process.exitCode = 1;
  }
}

function isDirectRun(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(entry)).href;
  } catch {
    return false;
  }
}

if (isDirectRun()) main(process.argv.slice(2));
