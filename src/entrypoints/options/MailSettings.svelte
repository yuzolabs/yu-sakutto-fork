<script lang="ts">
  import XIcon from '@lucide/svelte/icons/x';
  import { t } from '@/shared/i18n';
  import { displayLanguage } from '@/shared/languages';
  import {
    removeGmailTranslateLanguage,
    type GmailTranslateLanguages,
    type Settings,
    type SettingsPatch,
  } from '@/shared/settings';
  import { resolveMailBannerToggle } from '@/dom/mail-sites';

  interface Props {
    settings: Settings;
    uiLanguage: string;
    onChange: (patch: SettingsPatch) => void;
    onPermissionDenied?: () => void;
  }

  let { settings, uiLanguage, onChange, onPermissionDenied }: Props = $props();

  let mailDenied = $state(false);

  function gmailLanguageLists(): GmailTranslateLanguages {
    return {
      auto: [...settings.gmailAutoTranslateLangs],
      never: [...settings.gmailNeverTranslateLangs],
    };
  }

  function removeGmailLanguage(language: string): void {
    const next = removeGmailTranslateLanguage(language, gmailLanguageLists());
    onChange({ gmailAutoTranslateLangs: next.auto, gmailNeverTranslateLangs: next.never });
  }

  function clearGmailLanguages(kind: 'auto' | 'never'): void {
    const next = gmailLanguageLists();
    if (kind === 'auto') next.auto = [];
    else next.never = [];
    onChange({ gmailAutoTranslateLangs: next.auto, gmailNeverTranslateLangs: next.never });
  }

  function setBanner(event: Event): void {
    const input = event.currentTarget as HTMLInputElement;
    mailDenied = false;
    void (async () => {
      // User gesture: resolveMailBannerToggle must call permissions.request with no prior pause.
      const result = await resolveMailBannerToggle(input.checked);
      input.checked = result.on;
      if (result.denied) {
        mailDenied = true;
        onPermissionDenied?.();
        return;
      }
      onChange({ gmailTranslateBanner: result.on });
    })();
  }

  const lists = [
    {
      kind: 'auto',
      label: 'settingsGmailAutoLangs',
      attr: 'gmail-auto-langs',
    },
    {
      kind: 'never',
      label: 'settingsGmailNeverLangs',
      attr: 'gmail-never-langs',
    },
  ] as const;
</script>

<div class="group">
  <label class="setting">
    <span class="setting-text">
      <span class="setting-label">{t('settingsGmailBanner')}</span>
    </span>
    <input
      class="switch"
      type="checkbox"
      role="switch"
      data-sakutto="gmail-banner"
      checked={settings.gmailTranslateBanner}
      onchange={setBanner}
    />
  </label>
  {#if mailDenied}
    <p class="setting-error" role="alert" data-sakutto="mail-banner-denied">
      {t('mailBannerPermissionDenied')}
    </p>
  {/if}

  {#if settings.gmailTranslateBanner}
    {#each lists as list (list.kind)}
      {@const languages =
        list.kind === 'auto' ? settings.gmailAutoTranslateLangs : settings.gmailNeverTranslateLangs}
      {#if languages.length > 0}
        <div class="setting sub" data-sakutto={list.attr}>
          <div class="setting-text">
            <span class="setting-label">{t(list.label)}</span>
            <ul class="chips">
              {#each languages as language (language)}
                <li>
                  <span>{displayLanguage(language, uiLanguage)}</span>
                  <button
                    type="button"
                    data-sakutto="gmail-{list.kind}-lang-remove"
                    aria-label={`${t('settingsGmailRemoveLang')} ${displayLanguage(language, uiLanguage)}`}
                    onclick={() => removeGmailLanguage(language)}
                  >
                    <XIcon size={12} strokeWidth={2.5} />
                  </button>
                </li>
              {/each}
            </ul>
          </div>
          <button
            type="button"
            class="link-button"
            data-sakutto="{list.attr}-clear"
            onclick={() => clearGmailLanguages(list.kind)}
          >
            {t('settingsGmailClearLangs')}
          </button>
        </div>
      {/if}
    {/each}
  {/if}
</div>

<style>
  .chips {
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-1);
    margin-top: var(--space-1);
  }

  .chips li {
    display: inline-flex;
    align-items: center;
    gap: 2px;
    padding: 1px 4px 1px 10px;
    border-radius: 999px;
    background: var(--surface-muted);
  }

  .chips button {
    display: inline-flex;
    padding: 4px;
    border: 0;
    border-radius: 50%;
    background: none;
    color: var(--muted);
  }
</style>
