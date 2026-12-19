import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { classifyChanges, classifyNameStatus, parseNameStatus } from '../scripts/ci-changed';
import { normalizeEol } from './support/eol';

describe('CI change scope', () => {
  it('skips docs and markdown', () => {
    expect(classifyChanges(['README.md', 'docs/BUILDING.md'])).toEqual({
      wllama: false,
      code: false,
      bundle: false,
    });
  });

  it('runs checks for extension code without rebuilding wllama', () => {
    expect(classifyChanges(['README.md', 'src/dom/session.ts'])).toEqual({
      wllama: false,
      code: true,
      bundle: false,
    });
  });

  it('treats the pinned wllama inputs as a rebuild', () => {
    expect(
      classifyChanges([
        'scripts/wllama/pins.ts',
        'scripts/wllama/patches/0001-static-worker-script.patch',
      ]),
    ).toEqual({ wllama: true, code: true, bundle: true });
  });

  it('does not run the model bench from the workflow', () => {
    const workflow = normalizeEol(
      readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8'),
    );
    expect(workflow).toContain('pnpm bench:equality --check');
    expect(workflow).toContain('pnpm bench:pdf:layout');
    expect(
      workflow
        .replaceAll('pnpm bench:equality --check', '')
        .replaceAll('pnpm bench:pdf:layout', ''),
    ).not.toContain('pnpm bench');
    expect(workflow).not.toContain('scripts/bench');
    expect(workflow).toContain("cancel-in-progress: ${{ github.event_name == 'pull_request' }}");
    expect(workflow).toContain('types: [opened, synchronize, reopened, ready_for_review]');
    expect(workflow).toContain('uses: ./.github/actions/build-wllama');
    expect(workflow).toContain('skip-wllama: true');
    expect(workflow).toContain('name: wllama-dist');
    expect(workflow).not.toContain('github.event.pull_request.draft == false');
  });

  it('packages when the upload step changes and leaves ordinary code alone', () => {
    expect(classifyChanges(['.github/actions/package-extension/action.yml'])).toEqual({
      wllama: false,
      code: true,
      bundle: true,
    });
    expect(classifyChanges(['.github/actions/build-wllama/action.yml'])).toEqual({
      wllama: false,
      code: true,
      bundle: true,
    });
    expect(classifyChanges(['scripts/wllama-cache-key.ts'])).toEqual({
      wllama: false,
      code: true,
      bundle: true,
    });
    expect(classifyChanges(['.github/workflows/ci.yml', 'scripts/web-ext-lint.ts'])).toEqual({
      wllama: false,
      code: true,
      bundle: true,
    });
  });

  it('does not rebuild wasm for the package-audit script', () => {
    expect(classifyChanges(['scripts/verify-package.ts', 'tests/package-audit.test.ts'])).toEqual({
      wllama: false,
      code: true,
      bundle: false,
    });
  });

  it('does not rebuild the zip for the tag workflow alone', () => {
    expect(
      classifyChanges([
        '.github/workflows/release.yml',
        'scripts/release/cli.ts',
        'docs/RELEASING.md',
      ]),
    ).toEqual({
      wllama: false,
      code: true,
      bundle: false,
    });
  });

  it('requires a new changeset when package files change', () => {
    expect(
      classifyNameStatus(parseNameStatus(['M\tpackages/core/src/index.ts'])).needsChangeset,
    ).toBe(true);
  });

  it('accepts a newly added changeset for package changes', () => {
    expect(
      classifyNameStatus(
        parseNameStatus(['M\tpackages/core/src/index.ts', 'A\t.changeset/calm-pandas-smile.md']),
      ).needsChangeset,
    ).toBe(false);
  });

  it('does not require a changeset for a library version release pull request', () => {
    const lines = [
      'D\t.changeset/engine-wllama-cpu-parallel.md',
      'D\t.changeset/speed-perceived-coldstart.md',
      'M\tpackages/core/CHANGELOG.md',
      'M\tpackages/core/package.json',
      'M\tpackages/models/CHANGELOG.md',
      'M\tpackages/models/package.json',
      'M\tscripts/ci-changed.ts',
      'M\ttests/ci-changed.test.ts',
    ];
    expect(classifyNameStatus(parseNameStatus(lines)).needsChangeset).toBe(false);
  });

  it('still requires a changeset when package source changes alongside version files', () => {
    expect(
      classifyNameStatus(
        parseNameStatus(['M\tpackages/core/package.json', 'M\tpackages/core/src/index.ts']),
      ).needsChangeset,
    ).toBe(true);
  });

  it('does not count the changeset README, config, or an existing changeset', () => {
    expect(
      classifyNameStatus(
        parseNameStatus([
          'M\tpackages/core/src/index.ts',
          'A\t.changeset/README.md',
          'M\t.changeset/config.json',
          'M\t.changeset/existing.md',
        ]),
      ).needsChangeset,
    ).toBe(true);
  });

  it('does not require a changeset outside packages', () => {
    expect(
      classifyNameStatus(parseNameStatus(['M\tsrc/entrypoints/background.ts'])).needsChangeset,
    ).toBe(false);
  });

  it('does not count a nested changeset file', () => {
    expect(
      classifyNameStatus(
        parseNameStatus(['M\tpackages/core/src/index.ts', 'A\t.changeset/nested/foo.md']),
      ).needsChangeset,
    ).toBe(true);
  });

  it('keeps both paths of a rename record', () => {
    expect(parseNameStatus(['R100\tpackages/core/src/old.ts\tpackages/core/src/new.ts'])).toEqual([
      {
        status: 'R100',
        path: 'packages/core/src/new.ts',
        previousPath: 'packages/core/src/old.ts',
      },
    ]);
  });

  it('requires a changeset when a package file is renamed out of packages', () => {
    expect(
      classifyNameStatus(parseNameStatus(['R100\tpackages/core/src/old.ts\tsrc/old.ts']))
        .needsChangeset,
    ).toBe(true);
  });

  it('accepts a new changeset for a package file renamed out of packages', () => {
    expect(
      classifyNameStatus(
        parseNameStatus([
          'R100\tpackages/core/src/old.ts\tsrc/old.ts',
          'A\t.changeset/calm-pandas-smile.md',
        ]),
      ).needsChangeset,
    ).toBe(false);
  });

  it('wires the changeset requirement into pull request CI', () => {
    const workflow = normalizeEol(
      readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8'),
    );
    expect(workflow).toContain('git diff --name-status "$BASE_SHA" HEAD');
    expect(workflow).toContain('node scripts/ci-changed.ts --name-status --stdin');
    expect(workflow).toContain(
      "github.event_name == 'pull_request' && steps.scope.outputs.changeset == 'true'",
    );
  });
});
