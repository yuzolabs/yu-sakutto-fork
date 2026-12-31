import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { normalizeEol } from './support/eol';

const workflowsDir = new URL('../.github/workflows/', import.meta.url);

function workflowSource(name: string): string {
  return normalizeEol(readFileSync(new URL(name, workflowsDir), 'utf8'));
}

function workflowJob(source: string, id: string): string {
  const jobsBlock = source.split(/^jobs:\n/m)[1] ?? '';
  const jobs = jobsBlock.split(/^(?= {2}[a-z][\w-]*:\n)/m);
  return jobs.find((job) => job.startsWith(`  ${id}:\n`)) ?? '';
}

describe('CI workflow guardrails', () => {
  it('gives every job a timeout', () => {
    for (const name of readdirSync(workflowsDir).filter((file) => file.endsWith('.yml'))) {
      const source = workflowSource(name);
      const jobsBlock = source.split(/^jobs:\n/m)[1];
      expect(jobsBlock, name).toBeDefined();
      const jobs = [...(jobsBlock ?? '').matchAll(/^ {2}[a-z][\w-]*:/gm)];
      expect(jobs.length, name).toBeGreaterThan(0);
      const timeouts = [...source.matchAll(/timeout-minutes:/g)].length;
      expect(timeouts, name).toBeGreaterThanOrEqual(jobs.length);
    }
  });

  it('grants actions: write per job, never to the whole workflow', () => {
    const ci = workflowSource('ci.yml');
    expect(ci.split(/^jobs:\n/m)[0]).not.toContain('actions: write');
    for (const id of ['changes', 'checks', 'pinned-wllama']) {
      expect(workflowJob(ci, id)).not.toContain('actions: write');
    }
    for (const id of [
      'checks-static',
      'checks-unit',
      'e2e',
      'caption-quality',
      'wllama',
      'package',
    ]) {
      expect(workflowJob(ci, id)).toContain('actions: write');
    }
  });

  it('pins third-party actions to a commit outside the release workflow', () => {
    const release = ['release.yml'];
    const actionsDir = new URL('../.github/actions/', import.meta.url);
    const sources = [
      ...readdirSync(workflowsDir)
        .filter((file) => file.endsWith('.yml') && !release.includes(file))
        .map(workflowSource),
      ...readdirSync(actionsDir).map((name) =>
        normalizeEol(readFileSync(new URL(`${name}/action.yml`, actionsDir), 'utf8')),
      ),
    ];
    const used = sources.flatMap((source) =>
      [...source.matchAll(/uses: (?!\.\/)(.+)$/gmu)].map((match) => match[1]),
    );
    expect(used.length).toBeGreaterThan(0);
    for (const action of used) expect(action).toMatch(/@[0-9a-f]{40} # v\d+\.\d+\.\d+$/u);
  });

  it('does not cancel in-progress compiles on main', () => {
    const ci = workflowSource('ci.yml');
    expect(ci).toContain("cancel-in-progress: ${{ github.event_name == 'pull_request' }}");
    expect(ci).not.toMatch(/^ {2}cancel-in-progress: true$/mu);
  });

  it('runs pull_request checks on drafts and on ready_for_review', () => {
    const ci = workflowSource('ci.yml');
    expect(ci).toContain('types: [opened, synchronize, reopened, ready_for_review]');
    expect(ci).not.toContain('github.event.pull_request.draft == false');
  });

  it('builds wllama once and packages from that artifact', () => {
    const ci = workflowSource('ci.yml');
    expect(ci).toMatch(/^ {2}wllama:$/m);
    expect(ci).toContain('needs: [changes, wllama]');
    expect(ci).toContain('skip-wllama: true');
    expect(ci).toContain('name: wllama-dist');
    expect(ci).toContain('target: [chrome, firefox]');
  });

  it('retains Firefox ZIP verification, web-ext lint, and unpacked reproducibility check without redundant zips', () => {
    const ci = workflowSource('ci.yml');
    const action = normalizeEol(
      readFileSync(
        new URL('../.github/actions/package-extension/action.yml', import.meta.url),
        'utf8',
      ),
    );
    const wxtConfig = normalizeEol(
      readFileSync(new URL('../wxt.config.ts', import.meta.url), 'utf8'),
    );
    expect(wxtConfig).toContain('zipSources: false');
    expect(workflowJob(ci, 'package')).not.toContain('rebuild-unpacked:');
    expect(action).not.toContain('rebuild-unpacked:');
    expect(action).not.toContain('source:firefox');
    expect(action).toContain('run: pnpm zip:firefox');
    expect(action).toContain('run: pnpm lint:firefox');
    expect(action).toContain('cp -a .output/firefox-mv3 /tmp/firefox-mv3-first');
    expect(action).toContain('pnpm build:firefox');
    expect(action).toContain(
      'node scripts/compare-extension-builds.ts /tmp/firefox-mv3-first .output/firefox-mv3',
    );
    expect(action).toContain("steps.playwright-cache.outputs.cache-hit != 'true'");
  });

  it('runs the caption quality specs in their own job without duplicating them in the shards', () => {
    const ci = workflowSource('ci.yml');
    const excludes = workflowJob(ci, 'e2e').match(/--grep-invert '([^']+)'/u)?.[1];
    expect(excludes).toBeDefined();
    const pattern = new RegExp(excludes ?? '', 'u');
    const { scripts } = JSON.parse(
      readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
    ) as { scripts: Record<string, string> };
    const files = readdirSync(new URL('../e2e/', import.meta.url))
      .filter((file) => file.endsWith('.spec.ts'))
      .filter((file) => pattern.test(`${file} example test title`));
    expect(files.length).toBeGreaterThan(0);
    expect(files.map((file) => `e2e/${file}`).sort()).toEqual(
      (scripts['caption:quality']?.match(/e2e\/[^ ]+\.spec\.ts/gu) ?? []).sort(),
    );
    expect(workflowJob(ci, 'caption-quality')).toContain(
      "if: ${{ github.event_name != 'pull_request' || needs.changes.outputs.code == 'true' }}",
    );
  });

  it('keeps quality jobs on every PR', () => {
    const ci = workflowSource('ci.yml');
    expect(ci).toContain('pnpm lint');
    expect(ci).toContain('pnpm format:check');
    expect(ci).toContain('pnpm typecheck');
    expect(ci).toContain('pnpm test');
    expect(ci).toContain('pnpm test:e2e');
    expect(ci).toContain('pnpm bench:equality --check');
    expect(ci).toContain('pnpm bench:pdf:layout');
    expect(ci).toContain('node scripts/wllama/build.ts --check');
    expect(
      ci.replaceAll('pnpm bench:equality --check', '').replaceAll('pnpm bench:pdf:layout', ''),
    ).not.toContain('pnpm bench');
  });

  it('splits static, unit, and sharded e2e behind the checks aggregate', () => {
    const ci = workflowSource('ci.yml');
    const staticJob = workflowJob(ci, 'checks-static');
    expect(staticJob).toContain('pnpm lint');
    expect(staticJob).toContain('pnpm format:check');
    expect(staticJob).toContain('pnpm typecheck');
    expect(staticJob).not.toContain('pnpm test');
    expect(staticJob).not.toContain('needs: changes');

    const unitJob = workflowJob(ci, 'checks-unit');
    expect(unitJob).toContain('fetch-depth: 0');
    expect(unitJob).toContain('shard: [1, 2]');
    expect(unitJob).toContain('pnpm test --shard=${{ matrix.shard }}/2');
    expect(unitJob).toContain('pnpm bench:pdf:layout');
    expect(unitJob).toContain('pnpm bench:equality --check');
    expect(unitJob).not.toContain('pnpm test:e2e');
    expect(unitJob).not.toContain('needs: changes');

    const changesJob = workflowJob(ci, 'changes');
    expect(changesJob).not.toContain('fetch-depth: 0');
    expect(changesJob).toContain('git fetch --no-tags --depth=1 origin "$BASE_SHA"');

    const pinnedJob = workflowJob(ci, 'pinned-wllama');
    expect(pinnedJob).not.toContain('needs: changes');

    const e2eJob = workflowJob(ci, 'e2e');
    expect(e2eJob).toContain('shard: [1, 2, 3, 4, 5, 6]');
    expect(e2eJob).toContain('pnpm test:e2e --shard=${{ matrix.shard }}/6');
    expect(e2eJob).toContain(
      "if: ${{ github.event_name != 'pull_request' || needs.changes.outputs.code == 'true' }}",
    );
    expect(e2eJob).toContain('playwright-chromium-');
    expect(e2eJob).toContain('pnpm exec playwright install chromium');
    expect(e2eJob).not.toMatch(/run:.*--with-deps/);
    expect(e2eJob).toContain("PLAYWRIGHT_SKIP_INSTALL: '1'");
    expect(e2eJob).toContain("steps.playwright-cache.outputs.cache-hit != 'true'");

    for (const id of ['checks-static', 'checks-unit', 'e2e', 'caption-quality']) {
      const job = workflowJob(ci, id);
      expect(job).toMatch(/pnpm\/action-setup@[0-9a-f]{40} # v6\./u);
      expect(job).toContain('cache: pnpm');
      expect(job).toContain('pnpm install --frozen-lockfile');
    }

    const captionQualityJob = workflowJob(ci, 'caption-quality');
    expect(captionQualityJob).toContain('pnpm caption:quality');
    expect(captionQualityJob).toContain('playwright-chromium-');
    expect(captionQualityJob).toContain("PLAYWRIGHT_SKIP_INSTALL: '1'");

    const checksJob = workflowJob(ci, 'checks');
    expect(checksJob).toContain('name: checks');
    expect(checksJob).toContain(
      'needs: [changes, checks-static, checks-unit, e2e, caption-quality]',
    );
    expect(checksJob).toContain('if: ${{ always() }}');
    expect(checksJob).toContain("contains(needs.*.result, 'failure')");
    expect(checksJob).toContain("contains(needs.*.result, 'cancelled')");
  });

  it('shards Playwright at the test level so one large spec cannot unbalance e2e', () => {
    const config = readFileSync(new URL('../playwright.config.ts', import.meta.url), 'utf8');
    expect(config).toContain('fullyParallel: true');
    expect(config).toMatch(/workers:\s*process\.env\.CI\s*\?\s*3\s*:\s*1/);
  });

  it('documents SLOs, cache busting, and the merge-conflict skip', () => {
    const docs = normalizeEol(readFileSync(new URL('../docs/CI.md', import.meta.url), 'utf8'));
    expect(docs).toContain('PR feedback p50');
    expect(docs).toContain('wllama-v2-');
    expect(docs).toContain('merge conflict');
    expect(docs).toContain('from-source');
    expect(docs).toContain('fetch-depth: 0');
    expect(docs).toContain('Required checks');
  });
});
