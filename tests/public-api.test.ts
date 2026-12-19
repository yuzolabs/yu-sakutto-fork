import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  checkPublicApiReports,
  publicApiReport,
  writePublicApiReports,
} from '../scripts/public-api.ts';

const roots: string[] = [];

describe('public API reports', () => {
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  it('builds the report from publishConfig.exports instead of every source export', () => {
    const { packagesRoot } = withPackage({ publishServer: false });
    const report = publicApiReport('core', { packagesRoot });

    expect(report).toContain('## Published subpaths');
    expect(report).toContain('- `.`');
    expect(report).not.toContain('- `./server`');
    expect(report).toContain('## src/index.d.ts');
    expect(report).not.toContain('## src/server.d.ts');
  });

  it('fails the check when a published subpath is removed', () => {
    const { packagesRoot, packageRoot } = withPackage();
    writePublicApiReports({ packagesRoot, packageNames: ['core'] });
    expect(checkPublicApiReports({ packagesRoot, packageNames: ['core'] })).toEqual([]);

    writeManifest(packageRoot, { publishServer: false });
    expect(checkPublicApiReports({ packagesRoot, packageNames: ['core'] })).toEqual([
      'packages/core/api-report.txt is out of date',
    ]);
  });

  it('falls back to exports when publishConfig.exports is absent', () => {
    const { packagesRoot } = withPackage({ publishConfig: false });
    const report = publicApiReport('core', { packagesRoot });

    expect(report).toContain('- `./server`');
    expect(report).toContain('## src/server.d.ts');
  });
});

function withPackage(options: { publishServer?: boolean; publishConfig?: boolean } = {}): {
  packagesRoot: string;
  packageRoot: string;
} {
  const packagesRoot = mkdtempSync(join(tmpdir(), 'sakutto-public-api-'));
  roots.push(packagesRoot);
  const packageRoot = join(packagesRoot, 'core');
  mkdirSync(join(packageRoot, 'src'), { recursive: true });
  writeFileSync(join(packageRoot, 'src/index.ts'), 'export const root = true;\n');
  writeFileSync(join(packageRoot, 'src/server.ts'), 'export const server = true;\n');
  writeManifest(packageRoot, options);
  return { packagesRoot, packageRoot };
}

function writeManifest(
  packageRoot: string,
  options: { publishServer?: boolean; publishConfig?: boolean },
): void {
  const publishedExports = {
    '.': { types: './dist/index.d.ts', import: './dist/index.js' },
    ...(options.publishServer === false
      ? {}
      : { './server': { types: './dist/server.d.ts', import: './dist/server.js' } }),
  };
  writeFileSync(
    join(packageRoot, 'package.json'),
    `${JSON.stringify(
      {
        name: '@sakutto/core',
        version: '1.0.0',
        exports: {
          '.': './src/index.ts',
          './server': './src/server.ts',
        },
        ...(options.publishConfig === false
          ? {}
          : { publishConfig: { exports: publishedExports } }),
      },
      null,
      2,
    )}\n`,
  );
}
