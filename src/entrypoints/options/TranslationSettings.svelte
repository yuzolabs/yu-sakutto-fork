<script lang="ts">
  import { t } from '@/shared/i18n';
  import { JA_EASY_TARGET } from '@/shared/languages';
  import {
    TRANSLATION_POPUP_SIZE_MAX,
    TRANSLATION_POPUP_SIZE_MIN,
    normalizePlainTextLineBreaks,
    normalizeTranslationPopupSize,
    normalizeTranslationReveal,
    type Settings,
    type SettingsPatch,
  } from '@/shared/settings';
  import LanguageField from '@/ui/LanguageField.svelte';

  interface Props {
    settings: Settings;
    uiLanguage: string;
    onChange: (patch: SettingsPatch) => void;
  }

  let { settings, uiLanguage, onChange }: Props = $props();

  let popupPreviewSize = $derived(settings.translationPopupSize);
  const popupPreviewFontPx = $derived((popupPreviewSize / 100) * 12);
  const popupSliderPct = $derived(
    ((popupPreviewSize - TRANSLATION_POPUP_SIZE_MIN) /
      (TRANSLATION_POPUP_SIZE_MAX - TRANSLATION_POPUP_SIZE_MIN)) *
      100,
  );

  function updateTranslationPopupSize(event: Event) {
    const input = event.currentTarget as HTMLInputElement;
    const size = normalizeTranslationPopupSize(input.value);
    popupPreviewSize = size;
    onChange({ translationPopupSize: size });
  }
</script>

<div class="group">
  <div class="setting">
    <div class="setting-text">
      <span class="setting-label">{t('targetLanguageLabel')}</span>
    </div>
    <div class="setting-control language">
      <LanguageField
        value={settings.targetLanguage}
        {uiLanguage}
        onChange={(targetLanguage) => onChange({ targetLanguage })}
      />
    </div>
  </div>

  {#if settings.targetLanguage === 'ja' || settings.targetLanguage === JA_EASY_TARGET}
    <div class="setting">
      <div class="setting-text">
        <label class="setting-label" for="sakutto-form">{t('formalityLabel')}</label>
      </div>
      <div class="setting-control">
        <select
          id="sakutto-form"
          value={settings.form}
          onchange={(event) =>
            onChange({
              form:
                (event.currentTarget as HTMLSelectElement).value === 'plain' ? 'plain' : 'polite',
            })}
        >
          <option value="polite">{t('formalityPolite')}</option>
          <option value="plain">{t('formalityPlain')}</option>
        </select>
      </div>
    </div>
  {/if}

  <div class="setting">
    <div class="setting-text">
      <label class="setting-label" for="sakutto-display">{t('displayLabel')}</label>
    </div>
    <div class="setting-control">
      <select
        id="sakutto-display"
        value={settings.display}
        onchange={(event) =>
          onChange({
            display:
              (event.currentTarget as HTMLSelectElement).value === 'bilingual'
                ? 'bilingual'
                : 'replace',
          })}
      >
        <option value="replace">{t('displayReplace')}</option>
        <option value="bilingual">{t('displayBilingual')}</option>
      </select>
    </div>
  </div>

  <label class="setting" data-sakutto="show-original-on-hover">
    <span class="setting-text">
      <span class="setting-label">{t('showOriginalOnHoverLabel')}</span>
      <span class="setting-desc">{t('showOriginalOnHoverHelp')}</span>
    </span>
    <input
      class="switch"
      type="checkbox"
      role="switch"
      data-sakutto="show-original-on-hover-switch"
      checked={settings.showOriginalOnHover}
      onchange={(event) =>
        onChange({ showOriginalOnHover: (event.currentTarget as HTMLInputElement).checked })}
    />
  </label>

  <label class="setting" data-sakutto="page-bar">
    <span class="setting-text">
      <span class="setting-label">{t('settingsPageBar')}</span>
      <span class="setting-desc">{t('settingsPageBarDescription')}</span>
    </span>
    <input
      class="switch"
      type="checkbox"
      role="switch"
      data-sakutto="page-bar-switch"
      checked={settings.showPageBar}
      onchange={(event) =>
        onChange({ showPageBar: (event.currentTarget as HTMLInputElement).checked })}
    />
  </label>

  <div class="setting">
    <div class="setting-text">
      <label class="setting-label" for="sakutto-pace">{t('paceLabel')}</label>
    </div>
    <div class="setting-control">
      <select
        id="sakutto-pace"
        value={settings.pace}
        onchange={(event) =>
          onChange({
            pace: (event.currentTarget as HTMLSelectElement).value === 'fast' ? 'fast' : 'quality',
          })}
      >
        <option value="quality">{t('paceQuality')}</option>
        <option value="fast">{t('paceFast')}</option>
      </select>
    </div>
  </div>

  <div class="setting" data-sakutto="translation-reveal">
    <div class="setting-text">
      <label class="setting-label" for="translation-reveal">{t('translationRevealLabel')}</label>
    </div>
    <div class="setting-control">
      <select
        id="translation-reveal"
        value={settings.translationReveal}
        onchange={(event) =>
          onChange({
            translationReveal: normalizeTranslationReveal(
              (event.currentTarget as HTMLSelectElement).value,
            ),
          })}
      >
        <option value="sentence">{t('translationRevealSentence')}</option>
        <option value="smooth">{t('translationRevealSmooth')}</option>
        <option value="stream">{t('translationRevealStream')}</option>
      </select>
    </div>
  </div>

  <div class="setting" data-sakutto="plain-text-line-breaks">
    <div class="setting-text">
      <label class="setting-label" for="plain-text-line-breaks">
        {t('plainTextLineBreaksLabel')}
      </label>
    </div>
    <div class="setting-control">
      <select
        id="plain-text-line-breaks"
        value={settings.plainTextLineBreaks}
        onchange={(event) =>
          onChange({
            plainTextLineBreaks: normalizePlainTextLineBreaks(
              (event.currentTarget as HTMLSelectElement).value,
            ),
          })}
      >
        <option value="none">{t('plainTextLineBreaksNone')}</option>
        <option value="keep">{t('plainTextLineBreaksKeep')}</option>
        <option value="blank">{t('plainTextLineBreaksBlank')}</option>
        <option value="wider">{t('plainTextLineBreaksWider')}</option>
      </select>
    </div>
  </div>

  <div class="setting stack" data-sakutto="translation-popup-size">
    <div class="popup-size-head">
      <div class="setting-text">
        <label class="setting-label" for="translation-popup-size-slider">
          {t('translationPopupSizeLabel')}
        </label>
        <span class="setting-desc" aria-hidden="true">{popupPreviewSize}%</span>
      </div>
      <div class="popup-size-control">
        <input
          id="translation-popup-size-slider"
          type="range"
          min={TRANSLATION_POPUP_SIZE_MIN}
          max={TRANSLATION_POPUP_SIZE_MAX}
          step="1"
          value={settings.translationPopupSize}
          aria-label={t('translationPopupSizeLabel')}
          data-sakutto="translation-popup-size-slider"
          style:background="linear-gradient(to right, var(--accent) 0%, var(--accent) {popupSliderPct}%,
          color-mix(in srgb, var(--accent) 24%, transparent) {popupSliderPct}%, color-mix(in srgb,
          var(--accent) 24%, transparent) 100%)"
          oninput={updateTranslationPopupSize}
        />
        <div class="popup-size-ticks" aria-hidden="true">
          <span>{TRANSLATION_POPUP_SIZE_MIN}%</span>
          <span>{TRANSLATION_POPUP_SIZE_MAX}%</span>
        </div>
      </div>
    </div>
    <div class="popup-preview" aria-hidden="true">
      <div class="popup-preview-card" style:font-size="{popupPreviewFontPx}px">
        <p class="popup-preview-kicker">{t('optionsPopupPreviewKicker')}</p>
        <p class="popup-preview-body">{t('optionsPopupPreviewBody')}</p>
        <p class="popup-preview-note">PLaMo</p>
      </div>
    </div>
  </div>

  <label class="setting" data-sakutto="selection-replace">
    <span class="setting-text">
      <span class="setting-label">{t('selectionReplaceLabel')}</span>
      <span class="setting-desc">{t('selectionReplaceHelp')}</span>
    </span>
    <input
      class="switch"
      type="checkbox"
      role="switch"
      checked={settings.selectionReplace}
      onchange={(event) =>
        onChange({ selectionReplace: (event.currentTarget as HTMLInputElement).checked })}
    />
  </label>
</div>

<style>
  .language :global(.field) {
    display: block;
  }

  .language :global(.field > span) {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip: rect(0 0 0 0);
  }

  .language :global(select) {
    display: block;
  }

  .popup-size-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-4);
    min-height: 44px;
  }

  .popup-size-control {
    display: grid;
    gap: 8px;
    width: 200px;
    max-width: 100%;
    min-width: 0;
    padding-top: 4px;
  }

  .popup-size-ticks {
    display: flex;
    justify-content: space-between;
    color: var(--opt-muted, var(--muted));
    font-size: 12px;
    font-variant-numeric: tabular-nums;
    line-height: 1;
  }

  .popup-preview {
    display: inline-flex;
    justify-self: start;
    align-items: center;
    max-width: 100%;
    padding: 8px 12px;
    border: 1px solid var(--opt-separator, var(--hairline));
    border-radius: 8px;
    background: var(--opt-card-bg, var(--surface));
    box-shadow: 0 1px 3px 0 rgb(60 64 67 / 0.16);
  }

  .popup-preview-card {
    max-width: 100%;
    color: var(--opt-text, var(--text));
    font-family: 'Segoe UI', 'Hiragino Sans', 'Noto Sans JP', sans-serif;
    line-height: 1.45;
  }

  .popup-preview-kicker,
  .popup-preview-body,
  .popup-preview-note {
    margin: 0;
  }

  .popup-preview-kicker,
  .popup-preview-note {
    color: var(--opt-muted, var(--muted));
    font-size: 0.8333em;
  }

  .popup-preview-kicker {
    margin-bottom: 4px;
    font-weight: 700;
  }

  .popup-preview-note {
    margin-top: 6px;
  }

  input[type='range'] {
    width: 100%;
  }

  @media (max-width: 640px) {
    .popup-size-head {
      flex-direction: column;
      align-items: stretch;
      gap: var(--space-2);
    }

    .popup-size-control {
      width: 100%;
    }
  }
</style>
