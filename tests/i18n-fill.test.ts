import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  fillMissingLocaleKeys,
  parseFillArgs,
  validateDraft,
} from '../scripts/i18n/fill-missing-locales.ts';
import type { PromptParts } from '../scripts/i18n/plamo.mjs';

interface MessageEntry {
  message: string;
  description?: string;
  placeholders?: Record<string, { content: string }>;
}

const roots: string[] = [];

function fixture(): string {
  const root = mkdtempSync(join(tmpdir(), 'sakutto-i18n-fill-'));
  roots.push(root);
  return root;
}

function writeMessages(root: string, locale: string, messages: Record<string, MessageEntry>): void {
  mkdirSync(join(root, locale), { recursive: true });
  writeFileSync(join(root, locale, 'messages.json'), `${JSON.stringify(messages, null, 2)}\n`);
}

function readMessages(root: string, locale: string): Record<string, MessageEntry> {
  return JSON.parse(readFileSync(join(root, locale, 'messages.json'), 'utf8')) as Record<
    string,
    MessageEntry
  >;
}

function writeFixture(root: string): void {
  writeMessages(root, 'en', {
    alpha: { message: 'Alpha release' },
    beta: {
      message: 'You have $COUNT$ items',
      description: 'Storage count.',
      placeholders: { count: { content: '$1' } },
    },
  });
  writeMessages(root, 'ja', {});
  writeMessages(root, 'ko', {
    alpha: { message: '기존 번역' },
  });
  writeMessages(root, 'pt_BR', {});
}

afterEach(() => {
  while (roots.length > 0) rmSync(roots.pop() ?? '', { recursive: true, force: true });
});

describe('fillMissingLocaleKeys', () => {
  it('drafts only missing keys and keeps reviewed entries, metadata, and placeholders', async () => {
    const root = fixture();
    writeFixture(root);
    const calls: PromptParts[] = [];

    const result = await fillMissingLocaleKeys({
      baseDir: root,
      locales: ['ja', 'ko'],
      translateText: async (parts) => {
        calls.push(parts);
        return `[${parts.tgt}] ${parts.text}`;
      },
    });

    expect(result.written).toEqual(['ja', 'ko']);
    expect(result.drafted.ja).toEqual(['alpha', 'beta']);
    expect(result.drafted.ko).toEqual(['beta']);
    expect(result.manualMissing).toEqual(['alpha', 'beta']);

    const ja = readMessages(root, 'ja');
    expect(ja.alpha?.message).toBe('[ja] Alpha release');
    expect(ja.beta?.message).toBe('[ja] You have $COUNT$ items');
    expect(ja.beta?.description).toBe('Storage count.');
    expect(ja.beta?.placeholders).toEqual({ count: { content: '$1' } });

    const ko = readMessages(root, 'ko');
    expect(ko.alpha?.message).toBe('기존 번역');
    expect(ko.beta?.message).toBe('[ko] You have $COUNT$ items');
    expect(calls).toHaveLength(3);
    expect(calls.find((call) => call.text.includes('$COUNT$'))?.glossary).toContain('$COUNT$');
  });

  it('requires an explicit key before replacing existing copy', async () => {
    const root = fixture();
    writeFixture(root);
    await expect(
      fillMissingLocaleKeys({ baseDir: root, locales: ['ja'], force: true }),
    ).rejects.toThrow(/--force requires --key/);
  });

  it('replaces an existing entry only with key and force', async () => {
    const root = fixture();
    writeMessages(root, 'en', { alpha: { message: 'Alpha release' } });
    writeMessages(root, 'ja', { alpha: { message: '確認済み' } });
    writeMessages(root, 'pt_BR', { alpha: { message: 'Manual' } });

    await fillMissingLocaleKeys({
      baseDir: root,
      locales: ['ja'],
      keys: ['alpha'],
      force: true,
      translateText: async (parts) => `[${parts.tgt}] ${parts.text}`,
    });

    expect(readMessages(root, 'ja').alpha?.message).toBe('[ja] Alpha release');
  });

  it('rejects a draft that drops a placeholder and leaves the catalog unchanged', async () => {
    const root = fixture();
    writeMessages(root, 'en', { beta: { message: 'You have $COUNT$ items' } });
    writeMessages(root, 'ja', {});
    writeMessages(root, 'pt_BR', { beta: { message: 'Manual' } });
    const before = readFileSync(join(root, 'ja', 'messages.json'), 'utf8');

    await expect(
      fillMissingLocaleKeys({
        baseDir: root,
        locales: ['ja'],
        translateText: async () => 'アイテムがあります',
      }),
    ).rejects.toThrow(/changed placeholders/);
    expect(readFileSync(join(root, 'ja', 'messages.json'), 'utf8')).toBe(before);
  });

  it('fails loudly when a new catalog has no PLaMo mapping', async () => {
    const root = fixture();
    writeMessages(root, 'en', { alpha: { message: 'Alpha release' } });
    writeMessages(root, 'nl', {});
    writeMessages(root, 'pt_BR', {});

    await expect(
      fillMissingLocaleKeys({
        baseDir: root,
        translateText: async (parts) => parts.text,
      }),
    ).rejects.toThrow(/nl: add the PLaMo language mapping/);
  });

  it('stages forced rewrites so a rejected later draft leaves every catalog unchanged', async () => {
    const root = fixture();
    writeMessages(root, 'en', {
      beta: {
        message: 'You have $COUNT$ items',
        placeholders: { count: { content: '$1' } },
      },
    });
    writeMessages(root, 'ja', { beta: { message: '確認済み $COUNT$' } });
    writeMessages(root, 'ko', { beta: { message: '검토됨 $COUNT$' } });
    writeMessages(root, 'pt_BR', { beta: { message: 'Manual' } });
    const jaBefore = readFileSync(join(root, 'ja', 'messages.json'), 'utf8');
    const koBefore = readFileSync(join(root, 'ko', 'messages.json'), 'utf8');

    await expect(
      fillMissingLocaleKeys({
        baseDir: root,
        locales: ['ja', 'ko'],
        keys: ['beta'],
        force: true,
        translateText: async (parts) => (parts.tgt === 'ja' ? '新しい訳 $COUNT$' : '누락된 번역'),
      }),
    ).rejects.toThrow(/changed placeholders/);

    expect(readFileSync(join(root, 'ja', 'messages.json'), 'utf8')).toBe(jaBefore);
    expect(readFileSync(join(root, 'ko', 'messages.json'), 'utf8')).toBe(koBefore);
  });

  it('reports complete catalogs without calling the model', async () => {
    const root = fixture();
    writeMessages(root, 'en', { alpha: { message: 'Alpha release' } });
    writeMessages(root, 'ja', { alpha: { message: '確認済み' } });
    writeMessages(root, 'pt_BR', { alpha: { message: 'Manual' } });
    let calls = 0;

    const result = await fillMissingLocaleKeys({
      baseDir: root,
      locales: ['ja'],
      translateText: async (parts) => {
        calls += 1;
        return parts.text;
      },
    });

    expect(calls).toBe(0);
    expect(result.complete).toEqual(['ja']);
    expect(result.written).toEqual([]);
  });
});

describe('validateDraft and arguments', () => {
  it('accepts repeated placeholders as a multiset', () => {
    expect(() =>
      validateDraft('key', '$COUNT$ items and $COUNT$ files', '$COUNT$ 件と $COUNT$ 個'),
    ).not.toThrow();
    expect(() => validateDraft('key', '$COUNT$ items', 'items')).toThrow(/placeholders/);
  });

  it('parses repeated keys and locales', () => {
    expect(
      parseFillArgs([
        '--',
        '--key',
        'alpha',
        '--key=beta',
        '--locale',
        'ja',
        '--locale=ko',
        '--dry-run',
      ]),
    ).toEqual({
      keys: ['alpha', 'beta'],
      locales: ['ja', 'ko'],
      force: false,
      dryRun: true,
      help: false,
    });
  });
});
