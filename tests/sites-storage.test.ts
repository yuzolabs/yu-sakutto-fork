import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => {
  const values = new Map<string, unknown>();
  const read = (key: string | string[]): Record<string, unknown> => {
    const keys = Array.isArray(key) ? key : [key];
    const result: Record<string, unknown> = {};
    for (const name of keys) {
      if (values.has(name)) result[name] = values.get(name);
    }
    return result;
  };
  return {
    values,
    pendingRead: null as Promise<Record<string, unknown>> | null,
    read,
  };
});

vi.mock('wxt/browser', () => ({
  browser: {
    storage: {
      local: {
        get: async (key: string | string[]) => {
          if (state.pendingRead) {
            const pending = state.pendingRead;
            state.pendingRead = null;
            return pending;
          }
          return state.read(key);
        },
        set: async (values: Record<string, unknown>) => {
          for (const [name, value] of Object.entries(values)) state.values.set(name, value);
        },
      },
      onChanged: {
        addListener: () => undefined,
        removeListener: () => undefined,
      },
    },
  },
}));

const { deleteSiteRule, loadSiteRules, saveSiteRule } = await import('@/dom/sites');

beforeEach(() => {
  state.values.clear();
  state.pendingRead = null;
});

describe('site target migration', () => {
  it('strips stored per-site languages once so the global target applies again', async () => {
    state.values.set('siteRules', {
      'news.example': { host: 'news.example', auto: 'ask', targetLanguage: 'en' },
    });

    const first = await loadSiteRules();
    expect(first['news.example']?.targetLanguage).toBeUndefined();
    expect(first['news.example']?.auto).toBe('ask');

    await saveSiteRule({
      host: 'news.example',
      auto: 'ask',
      targetLanguage: 'ko',
    });
    const second = await loadSiteRules();
    expect(second['news.example']?.targetLanguage).toBe('ko');
  });
});

describe('site rule deletion', () => {
  it('removes one stored rule and leaves the others in place', async () => {
    state.values.set('siteRules', {
      'news.example': { host: 'news.example', auto: 'always' },
      'docs.example': { host: 'docs.example', auto: 'never' },
    });

    await deleteSiteRule('news.example');

    const rules = await loadSiteRules();
    expect(rules['news.example']).toBeUndefined();
    expect(rules['docs.example']).toMatchObject({ host: 'docs.example', auto: 'never' });
  });

  it('does not resurrect a rule deleted while the migration read was pending', async () => {
    const legacy = {
      'news.example': { host: 'news.example', auto: 'always', targetLanguage: 'en' },
      'docs.example': { host: 'docs.example', auto: 'never', targetLanguage: 'en' },
    };
    state.values.set('siteRules', legacy);

    let releaseRead: (value: Record<string, unknown>) => void = () => undefined;
    state.pendingRead = new Promise((resolve) => {
      releaseRead = resolve;
    });

    const pendingLoad = loadSiteRules();
    await deleteSiteRule('news.example');

    // The load captured this snapshot before the delete. Its migration must re-read
    // inside the write queue instead of writing the snapshot back.
    releaseRead({ siteRules: legacy });

    const loaded = await pendingLoad;
    expect(loaded['news.example']).toBeUndefined();
    expect(loaded['docs.example']?.targetLanguage).toBeUndefined();
    expect(state.values.get('siteRules')).toEqual({
      'docs.example': { host: 'docs.example', auto: 'never' },
    });
    expect(state.values.get('siteTargetMigration')).toBe(1);
  });

  it('normalizes the host before matching a stored rule', async () => {
    state.values.set('siteRules', {
      'news.example': { host: 'news.example', auto: 'ask' },
    });

    await deleteSiteRule('  NEWS.Example  ');

    const rules = await loadSiteRules();
    expect(rules['news.example']).toBeUndefined();
  });

  it('is a no-op for a host with no stored rule', async () => {
    state.values.set('siteRules', {
      'docs.example': { host: 'docs.example', auto: 'never' },
    });

    await deleteSiteRule('news.example');

    const rules = await loadSiteRules();
    expect(Object.keys(rules)).toEqual(['docs.example']);
  });

  it('serializes with a patch that is still saving', async () => {
    state.values.set('siteRules', {
      'news.example': { host: 'news.example', auto: 'ask' },
    });

    // The patch resolves first, then the delete removes what it saved: both writes land
    // in the queue, so the delete cannot read a half-written record.
    await Promise.all([
      saveSiteRule({ host: 'docs.example', auto: 'always' }),
      deleteSiteRule('news.example'),
    ]);

    const rules = await loadSiteRules();
    expect(rules['news.example']).toBeUndefined();
    expect(rules['docs.example']).toMatchObject({ host: 'docs.example', auto: 'always' });
  });
});
