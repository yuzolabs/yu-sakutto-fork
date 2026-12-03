import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const REPO_VERIFY_SCRIPT = fileURLToPath(new URL('../scripts/verify-wllama.mjs', import.meta.url));

function sha256(contents: Buffer | string): string {
  return createHash('sha256').update(contents).digest('hex');
}

interface FixtureRoots {
  mainDir: string;
  worktreeDir: string;
  workerContent: string;
}

describe('verify-wllama linked git worktree sync', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function createLinkedWorktreeFixture(): FixtureRoots {
    const rootDir = mkdtempSync(join(tmpdir(), 'sakutto-verify-wllama-worktree-'));
    tempDirs.push(rootDir);

    const mainDir = join(rootDir, 'main');
    const worktreeDir = join(rootDir, 'worktree');
    const gitWorktreeAdminDir = join(mainDir, '.git', 'worktrees', 'feature');

    mkdirSync(gitWorktreeAdminDir, { recursive: true });
    writeFileSync(join(gitWorktreeAdminDir, 'commondir'), '../..\n', 'utf8');

    const patchContent = 'diff --git a/test b/test\n--- a/test\n+++ b/test\n';
    mkdirSync(join(mainDir, 'scripts', 'wllama', 'patches'), { recursive: true });
    writeFileSync(
      join(mainDir, 'scripts', 'wllama', 'patches', '0001-test.patch'),
      patchContent,
      'utf8',
    );

    const wllamaContent = 'export const wllama = true;\n';
    const workerContent = [
      'function sakuttoInstallFirefoxWebGpuKick() {',
      '  if (RUN_OPTIONS.firefoxWebGpuKick === true) {',
      '    sakuttoInstallFirefoxWebGpuKick();',
      '  }',
      '}',
      '',
    ].join('\n');

    const mainDistDir = join(mainDir, 'vendor', 'wllama', 'dist');
    mkdirSync(mainDistDir, { recursive: true });
    writeFileSync(join(mainDistDir, 'wllama.js'), wllamaContent, 'utf8');
    writeFileSync(join(mainDistDir, 'wllama-worker.js'), workerContent, 'utf8');

    const manifest = {
      schemaVersion: 1,
      patches: [
        {
          file: '0001-test.patch',
          sha256: sha256(patchContent),
        },
      ],
      files: {
        'wllama.js': {
          bytes: Buffer.byteLength(wllamaContent, 'utf8'),
          sha256: sha256(wllamaContent),
          minimumBytes: 1,
        },
        'wllama-worker.js': {
          bytes: Buffer.byteLength(workerContent, 'utf8'),
          sha256: sha256(workerContent),
          minimumBytes: 1,
        },
      },
    };
    writeFileSync(
      join(mainDistDir, 'wllama-build.json'),
      `${JSON.stringify(manifest, null, 2)}\n`,
      'utf8',
    );

    mkdirSync(join(worktreeDir, 'scripts', 'wllama', 'patches'), { recursive: true });
    writeFileSync(join(worktreeDir, '.git'), `gitdir: ${gitWorktreeAdminDir}\n`, 'utf8');
    copyFileSync(REPO_VERIFY_SCRIPT, join(worktreeDir, 'scripts', 'verify-wllama.mjs'));
    writeFileSync(
      join(worktreeDir, 'scripts', 'wllama', 'patches', '0001-test.patch'),
      patchContent,
      'utf8',
    );

    return { mainDir, worktreeDir, workerContent };
  }

  it('syncs verified wllama artifacts from the main git worktree when missing', () => {
    const { worktreeDir, workerContent } = createLinkedWorktreeFixture();

    const stdout = execFileSync(
      process.execPath,
      [join(worktreeDir, 'scripts', 'verify-wllama.mjs')],
      {
        cwd: worktreeDir,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );

    const distWorkerPath = join(worktreeDir, 'vendor', 'wllama', 'dist', 'wllama-worker.js');
    const publicWorkerPath = join(worktreeDir, 'public', 'vendor', 'wllama', 'wllama-worker.js');

    expect(stdout).toContain('verified 2 files against wllama-build.json');
    expect(existsSync(distWorkerPath)).toBe(true);
    expect(existsSync(publicWorkerPath)).toBe(true);
    expect(readFileSync(publicWorkerPath, 'utf8')).toBe(workerContent);
  });

  it('still fails when a worktree patch differs from the synced manifest sha256', () => {
    const { worktreeDir } = createLinkedWorktreeFixture();
    writeFileSync(
      join(worktreeDir, 'scripts', 'wllama', 'patches', '0001-test.patch'),
      'diff --git a/drifted b/drifted\n',
      'utf8',
    );

    let exitStatus: number | null = null;
    let stderr = '';
    try {
      execFileSync(process.execPath, [join(worktreeDir, 'scripts', 'verify-wllama.mjs')], {
        cwd: worktreeDir,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      const execError = error as { status?: number | null; stderr?: string };
      exitStatus = execError.status ?? null;
      stderr = execError.stderr ?? '';
    }

    expect(exitStatus).not.toBeNull();
    expect(exitStatus).not.toBe(0);
    expect(stderr).toContain('does not match the manifest');
  });
});
