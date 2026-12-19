/**
 * Fills UI catalog entries that are missing after a key was added to English, using the same
 * local PLaMo 3 Translate server as `generate-locale.mjs`.
 *
 *   node scripts/i18n/fill-missing-locales.ts
 *   node scripts/i18n/fill-missing-locales.ts --key modelStorageLegend --force
 *
 * Existing translations are kept unless `--force` is given with an explicit `--key`. `pt_BR`
 * is never machine-drafted because PLaMo 3 Translate does not support Portuguese.
 */
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { GLOSSARY, translate, type PromptParts } from './plamo.mjs';

interface MessageEntry {
  message: string;
  description?: string;
  placeholders?: Record<string, { content: string }>;
}

type Messages = Record<string, MessageEntry>;
type TranslateText = (parts: PromptParts) => Promise<string>;

/** Catalog names are Chrome `_locales` spellings; values are PLaMo language spellings. */
export const PLAMO_CATALOG_TARGETS = {
  ja: 'ja',
  ko: 'ko',
  zh_CN: 'zh-hans',
  zh_TW: 'zh-hant',
  es: 'es',
  fr: 'fr',
  de: 'de',
  it: 'it',
  ru: 'ru',
  vi: 'vi',
  th: 'th',
  id: 'id',
} as const;

export type PLaMoCatalog = keyof typeof PLAMO_CATALOG_TARGETS;

export interface FillMissingOptions {
  baseDir?: string;
  translateText?: TranslateText;
  /** Restrict the run to these English keys. Without keys, every missing entry is drafted. */
  keys?: readonly string[];
  /** Restrict the run to these catalogs. `en` and `pt_BR` are not valid targets. */
  locales?: readonly string[];
  /** Replace existing entries for the explicit keys. Requires at least one key. */
  force?: boolean;
  dryRun?: boolean;
}

export interface FillMissingResult {
  drafted: Record<string, string[]>;
  complete: string[];
  manualMissing: string[];
  written: string[];
}

const DEFAULT_BASE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../../public/_locales');

function readCatalog(baseDir: string, locale: string): Messages {
  return JSON.parse(readFileSync(join(baseDir, locale, 'messages.json'), 'utf8')) as Messages;
}

function writeCatalog(baseDir: string, locale: string, messages: Messages): void {
  writeFileSync(
    join(baseDir, locale, 'messages.json'),
    `${JSON.stringify(messages, null, 2)}\n`,
    'utf8',
  );
}

function tokenSpellings(message: string): string[] {
  const seen = new Set<string>();
  const tokens: string[] = [];
  for (const match of message.matchAll(/\$([A-Za-z0-9_]+)\$/g)) {
    const spelling = match[1];
    if (!spelling) continue;
    const normalized = spelling.toLowerCase();
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    tokens.push(`$${spelling}$`);
  }
  return tokens;
}

function tokenMultiset(message: string): string[] {
  return [...message.matchAll(/\$([A-Za-z0-9_]+)\$/g)]
    .map((match) => match[1]?.toLowerCase())
    .filter((name): name is string => name !== undefined)
    .sort();
}

function glossaryFor(message: string): string {
  const tokens = tokenSpellings(message);
  return tokens.length === 0 ? GLOSSARY : `${GLOSSARY}, ${tokens.join(', ')}`;
}

export function validateDraft(key: string, source: string, draft: string): void {
  if (draft.trim().length === 0) throw new Error(`${key}: PLaMo returned an empty draft`);
  const expected = tokenMultiset(source);
  const actual = tokenMultiset(draft);
  if (JSON.stringify(expected) !== JSON.stringify(actual)) {
    throw new Error(
      `${key}: draft changed placeholders (expected ${expected.join(', ') || 'none'}; got ${
        actual.join(', ') || 'none'
      })`,
    );
  }
}

function entryWithMessage(source: MessageEntry, message: string): MessageEntry {
  const next: MessageEntry = { message };
  if (source.description !== undefined) next.description = source.description;
  if (source.placeholders !== undefined) next.placeholders = source.placeholders;
  return next;
}

function orderedCatalog(source: Messages, target: Messages, drafted: Map<string, MessageEntry>) {
  const next: Messages = {};
  for (const key of Object.keys(source)) {
    const entry = drafted.get(key) ?? target[key];
    if (entry !== undefined) next[key] = entry;
  }
  for (const key of Object.keys(target)) {
    if (next[key] === undefined && target[key] !== undefined) next[key] = target[key];
  }
  return next;
}

function catalogDirectories(baseDir: string): string[] {
  return readdirSync(baseDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
}

function targetLocales(baseDir: string, requested: readonly string[] | undefined): PLaMoCatalog[] {
  const all = Object.keys(PLAMO_CATALOG_TARGETS) as PLaMoCatalog[];
  const present = catalogDirectories(baseDir).filter(
    (locale) => locale !== 'en' && locale !== 'pt_BR',
  );
  const unmapped = present.filter((locale) => !all.includes(locale as PLaMoCatalog));
  if (unmapped.length > 0) {
    throw new Error(`${unmapped.join(', ')}: add the PLaMo language mapping before filling keys`);
  }
  if (requested === undefined || requested.length === 0) {
    return all.filter((locale) => present.includes(locale));
  }
  return requested.map((locale) => {
    if (!all.includes(locale as PLaMoCatalog)) {
      throw new Error(
        `${locale}: not a PLaMo-translated UI catalog (en is the source; pt_BR is manual)`,
      );
    }
    return locale as PLaMoCatalog;
  });
}

/**
 * Drafts entries missing from the PLaMo-supported catalogs. Japanese is included when a key is
 * absent, but existing Japanese copy is never overwritten unless `--force` explicitly asks for it.
 */
export async function fillMissingLocaleKeys(
  options: FillMissingOptions = {},
): Promise<FillMissingResult> {
  const baseDir = options.baseDir ?? DEFAULT_BASE_DIR;
  const translateText = options.translateText ?? translate;
  const source = readCatalog(baseDir, 'en');
  const sourceKeys = Object.keys(source);
  const selectedKeys =
    options.keys === undefined || options.keys.length === 0
      ? undefined
      : [...new Set(options.keys)];

  if (options.force === true && selectedKeys === undefined) {
    throw new Error('--force requires --key so existing reviewed copy is not replaced wholesale');
  }
  for (const key of selectedKeys ?? []) {
    if (source[key] === undefined) throw new Error(`${key}: no such key in the English catalog`);
  }

  const result: FillMissingResult = {
    drafted: {},
    complete: [],
    manualMissing: [],
    written: [],
  };
  const planned: { locale: PLaMoCatalog; messages: Messages }[] = [];

  for (const locale of targetLocales(baseDir, options.locales)) {
    const target = readCatalog(baseDir, locale);
    const wanted = (selectedKeys ?? sourceKeys).filter(
      (key) => target[key] === undefined || options.force === true,
    );
    if (wanted.length === 0) {
      result.complete.push(locale);
      continue;
    }

    const drafted = new Map<string, MessageEntry>();
    if (options.dryRun !== true) {
      for (const key of wanted) {
        const sourceEntry = source[key];
        if (sourceEntry === undefined) continue;
        const message = await translateText({
          text: sourceEntry.message,
          tgt: PLAMO_CATALOG_TARGETS[locale],
          src: 'en',
          glossary: glossaryFor(sourceEntry.message),
        });
        validateDraft(key, sourceEntry.message, message);
        drafted.set(key, entryWithMessage(sourceEntry, message));
      }
    } else {
      for (const key of wanted) {
        const sourceEntry = source[key];
        if (sourceEntry !== undefined) drafted.set(key, sourceEntry);
      }
    }

    result.drafted[locale] = wanted;
    planned.push({ locale, messages: orderedCatalog(source, target, drafted) });
  }

  if (options.dryRun !== true) {
    for (const plan of planned) {
      writeCatalog(baseDir, plan.locale, plan.messages);
      result.written.push(plan.locale);
    }
  }

  const manual = readCatalog(baseDir, 'pt_BR');
  result.manualMissing = (selectedKeys ?? sourceKeys).filter((key) => manual[key] === undefined);

  return result;
}

interface CliOptions {
  keys: string[];
  locales: string[];
  force: boolean;
  dryRun: boolean;
  help: boolean;
}

function valueAfter(args: readonly string[], index: number, flag: string): string {
  const value = args[index + 1];
  if (value === undefined || value.startsWith('--')) throw new Error(`${flag} needs a value`);
  return value;
}

export function parseFillArgs(args: readonly string[]): CliOptions {
  const options: CliOptions = { keys: [], locales: [], force: false, dryRun: false, help: false };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--') {
      continue;
    } else if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else if (arg === '--force') {
      options.force = true;
    } else if (arg === '--dry-run') {
      options.dryRun = true;
    } else if (arg === '--key') {
      options.keys.push(valueAfter(args, index, arg));
      index += 1;
    } else if (arg?.startsWith('--key=')) {
      options.keys.push(arg.slice('--key='.length));
    } else if (arg === '--locale') {
      options.locales.push(valueAfter(args, index, arg));
      index += 1;
    } else if (arg?.startsWith('--locale=')) {
      options.locales.push(arg.slice('--locale='.length));
    } else {
      throw new Error(`unknown argument: ${arg ?? ''}`);
    }
  }
  return options;
}

function usage(): string {
  return [
    'usage: node scripts/i18n/fill-missing-locales.ts [--key <key>] [--locale <catalog>] [--force] [--dry-run]',
    '',
    'Without --key, fills every English key missing from a PLaMo-supported UI catalog.',
    'pt_BR is manual because PLaMo 3 Translate does not support Portuguese.',
  ].join('\n');
}

function isDirectRun(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  return import.meta.url === pathToFileURL(resolve(entry)).href;
}

async function main(): Promise<void> {
  const args = parseFillArgs(process.argv.slice(2));
  if (args.help) {
    console.log(usage());
    return;
  }

  const result = await fillMissingLocaleKeys({
    keys: args.keys,
    locales: args.locales,
    force: args.force,
    dryRun: args.dryRun,
  });

  for (const locale of Object.keys(result.drafted)) {
    const keys = result.drafted[locale] ?? [];
    const action = args.dryRun ? 'would draft' : 'drafted';
    console.log(`${locale}: ${action} ${String(keys.length)} key(s): ${keys.join(', ')}`);
  }
  for (const locale of result.complete) console.log(`${locale}: already complete`);
  if (result.manualMissing.length > 0) {
    console.log(`pt_BR: translate by hand: ${result.manualMissing.join(', ')}`);
  }
  if (!args.dryRun) console.log('Review the wording before committing. Run: pnpm i18n:check');
}

if (isDirectRun()) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
