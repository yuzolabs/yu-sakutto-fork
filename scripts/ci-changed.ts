import { readFileSync, realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const BUNDLE_FILES = new Set([
  '.github/workflows/ci.yml',
  'scripts/package-artifact.ts',
  'scripts/web-ext-lint.ts',
  'scripts/compare-extension-builds.ts',
  'scripts/wllama-cache-key.ts',
]);

export interface ChangeScope {
  wllama: boolean;
  code: boolean;
  bundle: boolean;
}

export interface ChangedFile {
  status: string;
  path: string;
  previousPath?: string;
}

export interface ChangesetScope extends ChangeScope {
  needsChangeset: boolean;
}

const CHANGESET_IGNORED = new Set(['.changeset/README.md', '.changeset/config.json']);

function isBundleInput(file: string): boolean {
  return (
    file.startsWith('scripts/wllama/') ||
    file.startsWith('.github/actions/package-extension/') ||
    file.startsWith('.github/actions/build-wllama/') ||
    BUNDLE_FILES.has(file)
  );
}

export function classifyChanges(files: readonly string[]): ChangeScope {
  let wllama = false;
  let code = false;
  let bundle = false;

  for (const file of files) {
    if (file.startsWith('scripts/wllama/')) wllama = true;
    if (isBundleInput(file)) bundle = true;
    if (file.startsWith('docs/') || file.endsWith('.md')) continue;
    code = true;
  }

  if (wllama || bundle) code = true;
  return { wllama, code, bundle };
}

const CHANGESET_PREFIX = '.changeset/';

function isChangesetFile(path: string): boolean {
  if (!path.startsWith(CHANGESET_PREFIX) || !path.endsWith('.md')) return false;
  if (CHANGESET_IGNORED.has(path)) return false;
  return !path.slice(CHANGESET_PREFIX.length).includes('/');
}

export function parseNameStatus(lines: readonly string[]): ChangedFile[] {
  return lines
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => {
      const [status, ...paths] = line.split('\t');
      const path = paths.at(-1) ?? '';
      if (status === undefined || path === '') {
        throw new Error(`invalid --name-status line: ${line}`);
      }
      if (paths.length === 1) return { status, path };
      return { status, path, previousPath: paths[0] ?? '' };
    });
}

function changedPaths(file: ChangedFile): string[] {
  return file.previousPath === undefined ? [file.path] : [file.previousPath, file.path];
}

const LIBRARY_RELEASE_FILE = /^packages\/[^/]+\/(package\.json|CHANGELOG\.md)$/u;
const LIBRARY_RELEASE_SUPPORT = new Set(['scripts/ci-changed.ts', 'tests/ci-changed.test.ts']);

/** `pnpm changeset version` PRs: only package versions/changelogs and consumed changeset deletions. */
export function isLibraryReleaseVersionBump(files: readonly ChangedFile[]): boolean {
  let touchesPackage = false;
  for (const path of files.flatMap((file) => changedPaths(file))) {
    if (!path.startsWith('packages/')) continue;
    touchesPackage = true;
    if (!LIBRARY_RELEASE_FILE.test(path)) return false;
  }
  if (!touchesPackage) return false;

  for (const file of files) {
    const { path, status } = file;
    if (path.startsWith('packages/') || CHANGESET_IGNORED.has(path)) continue;
    if (path.startsWith(CHANGESET_PREFIX)) {
      if (status === 'D' && isChangesetFile(path)) continue;
      return false;
    }
    if (LIBRARY_RELEASE_SUPPORT.has(path)) continue;
    return false;
  }
  return true;
}

export function classifyNameStatus(files: readonly ChangedFile[]): ChangesetScope {
  const paths = files.flatMap((file) => changedPaths(file));
  const scope = classifyChanges(paths);
  const changesLibrary = paths.some((path) => path.startsWith('packages/'));
  const addsChangeset = files.some((file) => file.status === 'A' && isChangesetFile(file.path));
  const releaseVersionBump = isLibraryReleaseVersionBump(files);
  return {
    ...scope,
    needsChangeset: changesLibrary && !addsChangeset && !releaseVersionBump,
  };
}

function linesFrom(args: readonly string[]): string[] {
  if (args[0] === '--stdin') {
    return readFileSync(0, 'utf8')
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
  }
  return args.filter((line) => line.length > 0);
}

function isDirectRun(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  return import.meta.url === pathToFileURL(realpathSync(entry)).href;
}

if (isDirectRun()) {
  const args = process.argv.slice(2);
  const nameStatus = args[0] === '--name-status';
  const lines = linesFrom(nameStatus ? args.slice(1) : args);
  if (nameStatus) {
    const scope = classifyNameStatus(parseNameStatus(lines));
    process.stdout.write(
      `wllama=${scope.wllama}\ncode=${scope.code}\nbundle=${scope.bundle}\nchangeset=${scope.needsChangeset}\n`,
    );
  } else {
    const scope = classifyChanges(lines);
    process.stdout.write(`wllama=${scope.wllama}\ncode=${scope.code}\nbundle=${scope.bundle}\n`);
  }
}
