<script lang="ts">
  import { hasBuiltInTranslatorUi } from '@/shared/browser';
  import { t } from '@/shared/i18n';
  import {
    CHROME_ONLY_LANGUAGES,
    JA_EASY_TARGET,
    SUPPORTED_LANGUAGES,
    isChromeOnlyLanguage,
    isTargetLanguage,
    type TargetLanguage,
  } from '@/shared/languages';
  import { displayTargetLanguage } from './language-label';

  interface Props {
    value: string;
    uiLanguage: string;
    onChange: (language: TargetLanguage) => void;
    /** One row: the label on the left and the chosen language as a small pill on the right. */
    chip?: boolean;
    /**
     * Offer the Chrome-only targets. Page, PDF and text translation can hand them to the
     * built-in translator when it exists; a surface that cannot use it warns after selection.
     */
    chromeOnly?: boolean;
  }

  let { value, uiLanguage, onChange, chip = false, chromeOnly = true }: Props = $props();

  const languages = $derived([
    ...SUPPORTED_LANGUAGES.slice(0, 1),
    JA_EASY_TARGET,
    ...SUPPORTED_LANGUAGES.slice(1),
    ...(chromeOnly && hasBuiltInTranslatorUi() ? CHROME_ONLY_LANGUAGES : []),
  ]);

  function update(event: Event) {
    const select = event.currentTarget as HTMLSelectElement;
    if (!isTargetLanguage(select.value)) return;
    onChange(select.value);
  }
</script>

{#snippet options()}
  {#each languages as language (language)}
    <option value={language}>
      {displayTargetLanguage(language, uiLanguage)}{isChromeOnlyLanguage(language)
        ? t('chromeOnlySuffix')
        : ''}
    </option>
  {/each}
{/snippet}

{#if chip}
  <div class="chip-row">
    <span>{t('targetLanguageLabel')}</span>
    <!-- The pill shows only the chosen language; the real select lies invisible over it. -->
    <span class="chip">
      <span class="chip-value">
        {displayTargetLanguage(value, uiLanguage)}{isChromeOnlyLanguage(value)
          ? t('chromeOnlySuffix')
          : ''}
      </span>
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
      >
        <path d="m6 9 6 6 6-6" />
      </svg>
      <select {value} aria-label={t('targetLanguageLabel')} onchange={update}>
        {@render options()}
      </select>
    </span>
  </div>
{:else}
  <label class="field">
    <span>{t('targetLanguageLabel')}</span>
    <select {value} onchange={update}>
      {@render options()}
    </select>
  </label>
{/if}

<style>
  .field {
    display: grid;
    gap: var(--space-1);
  }

  .field > span {
    color: var(--muted);
    font-size: 11px;
    font-weight: 600;
  }

  select {
    width: 100%;
    padding: 7px 9px;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--surface);
    color: var(--text);
  }

  .chip-row {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    align-items: center;
    gap: var(--space-3);
    min-height: 32px;
  }

  .chip {
    position: relative;
    display: inline-flex;
    align-items: center;
    gap: 4px;
    max-width: 190px;
    min-height: 26px;
    padding: 1px 8px 1px 10px;
    border-radius: 999px;
    background: var(--surface-muted);
    font-weight: 600;
  }

  .chip:hover {
    background: var(--hairline);
  }

  .chip:has(select:focus-visible) {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }

  .chip-value {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .chip svg {
    flex: none;
    width: 12px;
    height: 12px;
    color: var(--muted);
  }

  .chip select {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    padding: 0;
    border: 0;
    opacity: 0;
    cursor: pointer;
    appearance: none;
  }
</style>
