import { browser } from 'wxt/browser';
import type { GlossaryEntry } from '@sakutto/core/engine/types';
import { normalizeGlossary } from '@sakutto/core/shared/glossary';
import { isTargetLanguage, type TargetLanguage } from '@/shared/languages';
import { isRecord } from '@/shared/object';
import {
  isComposePlacement,
  normalizeComposeFreePoint,
  type ComposeFreePoint,
  type ComposePlacement,
  type DisplayMode,
} from '@/shared/settings';

const SITE_RULES_KEY = 'siteRules';
/**
 * Site `targetLanguage` used to be written by the page-language heuristic, so a stored
 * value is not a reliable "this site was chosen on purpose" flag. Version 1 drops those
 * inferred languages once; a language set afterwards from the site list is kept.
 */
const SITE_TARGET_MIGRATION_KEY = 'siteTargetMigration';
const SITE_TARGET_MIGRATION = 1;

export type SiteAuto = 'ask' | 'always' | 'never';

export interface SiteRule {
  host: string;
  auto: SiteAuto;
  display?: DisplayMode;
  targetLanguage?: TargetLanguage;
  glossary?: GlossaryEntry[];
  /** When set, the compose bar on this host ignores the global position setting. */
  composePlacement?: ComposePlacement;
  /** Last drop point for `free` placement on this host, in CSS pixels. */
  composeFreePoint?: ComposeFreePoint;
}

export function pageHost(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.hostname.toLowerCase();
  } catch {
    return null;
  }
}

export function normalizeSiteRule(host: string, value: unknown): SiteRule | null {
  const normalizedHost = host.trim().toLowerCase();
  if (normalizedHost.length === 0 || !isRecord(value)) return null;

  const rule: SiteRule = {
    host: normalizedHost,
    auto: value.auto === 'always' || value.auto === 'never' ? value.auto : 'ask',
  };

  if (value.display === 'bilingual' || value.display === 'replace') rule.display = value.display;
  if (isTargetLanguage(value.targetLanguage)) rule.targetLanguage = value.targetLanguage;
  const glossary = normalizeGlossary(value.glossary);
  if (glossary.length > 0) rule.glossary = glossary;
  if (isComposePlacement(value.composePlacement)) rule.composePlacement = value.composePlacement;
  const freePoint = normalizeComposeFreePoint(value.composeFreePoint);
  if (freePoint) rule.composeFreePoint = freePoint;
  return rule;
}

export function normalizeSiteRules(value: unknown): Record<string, SiteRule> {
  if (!isRecord(value)) return {};

  const rules: Record<string, SiteRule> = {};
  for (const [host, rule] of Object.entries(value)) {
    const normalized = normalizeSiteRule(host, rule);
    if (normalized) rules[normalized.host] = normalized;
  }
  return rules;
}

/** Drops per-site languages so the global target is the default again. */
export function stripSiteTargetLanguages(
  rules: Record<string, SiteRule>,
): Record<string, SiteRule> {
  const next: Record<string, SiteRule> = {};
  for (const [host, rule] of Object.entries(rules)) {
    const copy: SiteRule = { ...rule };
    delete copy.targetLanguage;
    next[host] = copy;
  }
  return next;
}

interface StoredSiteRules {
  rules: Record<string, SiteRule>;
  migrated: boolean;
}

async function readSiteRulesFromStorage(): Promise<StoredSiteRules> {
  const stored = await browser.storage.local.get([SITE_RULES_KEY, SITE_TARGET_MIGRATION_KEY]);
  return {
    rules: normalizeSiteRules(stored[SITE_RULES_KEY]),
    migrated: stored[SITE_TARGET_MIGRATION_KEY] === SITE_TARGET_MIGRATION,
  };
}

/** Migrates a fresh read. Queued writes use this so the migration write stays serialized. */
async function loadSiteRulesUnlocked(): Promise<Record<string, SiteRule>> {
  const stored = await readSiteRulesFromStorage();
  if (stored.migrated) return stored.rules;

  const stripped = stripSiteTargetLanguages(stored.rules);
  await browser.storage.local.set({
    [SITE_RULES_KEY]: stripped,
    [SITE_TARGET_MIGRATION_KEY]: SITE_TARGET_MIGRATION,
  });
  return stripped;
}

export async function loadSiteRules(): Promise<Record<string, SiteRule>> {
  const stored = await readSiteRulesFromStorage();
  if (stored.migrated) return stored.rules;

  // Re-read inside the queue so a delete that landed after the read above cannot be
  // written back by the migration.
  return enqueueSiteWrite(loadSiteRulesUnlocked);
}

export async function loadSiteRule(host: string): Promise<SiteRule> {
  const rules = await loadSiteRules();
  return (
    rules[host] ?? {
      host,
      auto: 'ask',
    }
  );
}

let siteWriteQueue: Promise<unknown> = Promise.resolve();

export function saveSiteRule(rule: SiteRule): Promise<SiteRule> {
  return enqueueSiteWrite(() => saveSiteRuleUnlocked(rule));
}

/**
 * Removes the stored rule for `host` so the site follows the global settings again. A
 * host with no stored rule is a no-op, and the write stays inside the queue so a delete
 * cannot clobber a patch that is still saving.
 */
export function deleteSiteRule(host: string): Promise<void> {
  return enqueueSiteWrite(async () => {
    const rules = await loadSiteRulesUnlocked();
    const normalizedHost = host.trim().toLowerCase();
    if (!Object.hasOwn(rules, normalizedHost)) return;
    delete rules[normalizedHost];
    await browser.storage.local.set({ [SITE_RULES_KEY]: rules });
  });
}

/**
 * Merge a patch onto the stored rule for `host` inside the write queue, so two
 * bar-menu saves (placement, then drop point) cannot clobber each other.
 */
export function patchSiteRule(
  host: string,
  patch: (current: SiteRule) => SiteRule,
): Promise<SiteRule> {
  return enqueueSiteWrite(async () => {
    const rules = await loadSiteRulesUnlocked();
    const current: SiteRule = rules[host] ?? { host, auto: 'ask' };
    return saveSiteRuleUnlocked(patch({ ...current, host }));
  });
}

function enqueueSiteWrite<T>(work: () => Promise<T>): Promise<T> {
  const operation = siteWriteQueue.then(work);
  siteWriteQueue = operation.catch(() => undefined);
  return operation;
}

async function saveSiteRuleUnlocked(rule: SiteRule): Promise<SiteRule> {
  const rules = await loadSiteRulesUnlocked();
  const next = normalizeSiteRule(rule.host, rule);
  if (!next) return rule;
  rules[next.host] = next;
  await browser.storage.local.set({ [SITE_RULES_KEY]: rules });
  return next;
}

export function subscribeSiteRules(
  listener: (rules: Record<string, SiteRule>) => void,
): () => void {
  const handleChanges = (
    changes: Record<string, { newValue?: unknown }>,
    areaName: string,
  ): void => {
    if (areaName !== 'local') return;
    const change = changes[SITE_RULES_KEY];
    if (!change) return;
    listener(normalizeSiteRules(change.newValue));
  };

  browser.storage.onChanged.addListener(handleChanges);
  return () => browser.storage.onChanged.removeListener(handleChanges);
}

const SITE_HOST =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/iu;

export function isSiteHost(host: unknown): host is string {
  return typeof host === 'string' && SITE_HOST.test(host);
}

/** Origins to request when the user turns on translation for the open page. */
export function siteAccessOrigins(pageUrl: string): string[] | null {
  const host = pageHost(pageUrl);
  const pattern = originPattern(pageUrl);
  if (!host || !pattern || !isSiteHost(host)) return null;
  const origins = [`https://${host}/*`, `http://${host}/*`];
  if (!origins.includes(pattern)) origins.push(pattern);
  return origins;
}

/** Origins for a grant request, or null when the tab is not that host. */
export function grantOriginsFor(tabUrl: string | undefined, host: string): string[] | null {
  if (!tabUrl || pageHost(tabUrl) !== host) return null;
  return siteAccessOrigins(tabUrl);
}

export function originPattern(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return `${parsed.protocol}//${parsed.hostname}/*`;
  } catch {
    return null;
  }
}
