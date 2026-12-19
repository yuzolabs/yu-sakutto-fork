<script lang="ts">
  import { t } from '@/shared/i18n';
  import {
    JA_EASY_TARGET,
    isTargetLanguage,
    SUPPORTED_LANGUAGES,
    type TargetLanguage,
  } from '@/shared/languages';
  import {
    COMPOSE_PLACEMENTS,
    isComposePlacement,
    type Settings,
    type SettingsPatch,
  } from '@/shared/settings';
  import { composePairOther } from '@/shared/compose-translation';
  import { displayTargetLanguage } from '@/ui/language-label';
  import { requestAllSitesAccess, syncAllSitesContentScripts } from '@/dom/all-sites';
  import CircleCheckIcon from '@lucide/svelte/icons/circle-check';
  import CircleMinusIcon from '@lucide/svelte/icons/circle-minus';
  import { allSitesAccess } from './all-sites-access.svelte';
  import ComposeHowTo from './ComposeHowTo.svelte';

  interface Props {
    settings: Settings;
    uiLanguage: string;
    onChange: (patch: SettingsPatch) => void;
  }

  let { settings, uiLanguage, onChange }: Props = $props();

  let needsAllSites = $state<HTMLDialogElement>();

  function toggleIcon(event: Event): void {
    const input = event.currentTarget as HTMLInputElement;
    if (input.checked && allSitesAccess.granted !== true) {
      input.checked = false;
      needsAllSites?.showModal();
      return;
    }
    onChange({ composeIcon: input.checked });
  }

  function enableAllSites(): void {
    void (async () => {
      const granted = await requestAllSitesAccess();
      needsAllSites?.close();
      if (!granted) return;
      await syncAllSitesContentScripts();
      allSitesAccess.granted = true;
      onChange({ composeIcon: true });
    })();
  }

  const autoPair = $derived(
    ['ja', composePairOther('ja', settings.targetLanguage)]
      .map((language) => displayTargetLanguage(language as TargetLanguage, uiLanguage))
      .join(' ⇄ '),
  );

  const placementLabels = {
    above: 'composePlacementAbove',
    below: 'composePlacementBelow',
    corner: 'composePlacementCorner',
    free: 'composePlacementFree',
  } as const;

  function updateComposeTarget(event: Event) {
    const select = event.currentTarget as HTMLSelectElement;
    if (select.value.length === 0) {
      onChange({ composeTargetLanguage: null });
      return;
    }
    if (!isTargetLanguage(select.value)) return;
    onChange({ composeTargetLanguage: select.value as TargetLanguage });
  }

  function updateComposePlacement(event: Event) {
    const select = event.currentTarget as HTMLSelectElement;
    if (!isComposePlacement(select.value)) return;
    onChange({ composePlacement: select.value });
  }
</script>

<div class="group">
  <label class="setting">
    <span class="setting-text">
      <span class="setting-label">{t('composeIconSetting')}</span>
    </span>
    <input
      class="switch"
      type="checkbox"
      role="switch"
      checked={settings.composeIcon}
      onchange={toggleIcon}
    />
  </label>

  <div class="setting">
    <div class="setting-text">
      <label class="setting-label" for="compose-target">{t('composeTargetSetting')}</label>
    </div>
    <div class="setting-control">
      <select
        id="compose-target"
        value={settings.composeTargetLanguage ?? ''}
        onchange={updateComposeTarget}
      >
        <option value="">{t('composeTargetAuto', autoPair)}</option>
        {#each [...SUPPORTED_LANGUAGES.slice(0, 1), JA_EASY_TARGET, ...SUPPORTED_LANGUAGES.slice(1)] as language (language)}
          <option value={language}>{displayTargetLanguage(language, uiLanguage)}</option>
        {/each}
      </select>
    </div>
  </div>

  <label class="setting">
    <span class="setting-text">
      <span class="setting-label">{t('composeInstantSetting')}</span>
    </span>
    <input
      class="switch"
      type="checkbox"
      role="switch"
      checked={settings.composeInstantReplace}
      onchange={(event) =>
        onChange({ composeInstantReplace: (event.currentTarget as HTMLInputElement).checked })}
    />
  </label>

  <div class="setting">
    <div class="setting-text">
      <label class="setting-label" for="compose-placement">{t('composePlacementSetting')}</label>
    </div>
    <div class="setting-control">
      <select
        id="compose-placement"
        value={settings.composePlacement}
        onchange={updateComposePlacement}
      >
        {#each COMPOSE_PLACEMENTS as placement (placement)}
          <option value={placement}>{t(placementLabels[placement])}</option>
        {/each}
      </select>
    </div>
  </div>

  <ComposeHowTo {uiLanguage} />
</div>

<dialog class="options-dialog" bind:this={needsAllSites} aria-labelledby="needs-all-sites-title">
  <h3 id="needs-all-sites-title">{t('composeIconDialogTitle')}</h3>
  <div class="compare">
    <section class="on">
      <h4>
        <CircleCheckIcon size={16} /><span class="icon-text">
          {t('composeIconDialogOnHeading')}
        </span>
      </h4>
      <ul>
        {#each t('composeIconDialogOnItems').split('\n') as item (item)}
          <li>{item}</li>
        {/each}
      </ul>
    </section>
    <section class="off">
      <h4>
        <CircleMinusIcon size={16} /><span class="icon-text">
          {t('composeIconDialogOffHeading')}
        </span>
      </h4>
      <ul>
        {#each t('composeIconDialogOffItems').split('\n') as item (item)}
          <li>{item}</li>
        {/each}
      </ul>
    </section>
  </div>
  <p class="note">{t('composeIconDialogNote')}</p>
  <div class="dialog-actions">
    <button class="button secondary" type="button" onclick={() => needsAllSites?.close()}>
      {t('composeIconDialogCancel')}
    </button>
    <button class="button" type="button" onclick={enableAllSites}>
      {t('composeIconDialogEnable')}
    </button>
  </div>
</dialog>

<style>
  h3 {
    margin: 0 0 var(--space-2);
    font-size: 16px;
    font-weight: 600;
  }

  .compare {
    display: grid;
    gap: var(--space-3);
    margin-top: var(--space-3);
  }

  .compare section {
    padding: var(--space-3);
    border-radius: var(--radius-sm);
    background: var(--surface-muted);
  }

  h4 {
    display: flex;
    align-items: center;
    gap: 6px;
    margin: 0 0 var(--space-1);
    font-size: 13px;
    font-weight: 600;
  }

  .on h4 {
    color: var(--accent-strong);
  }

  .off h4 {
    color: var(--muted);
  }

  ul {
    display: grid;
    gap: 2px;
    margin: 0;
    padding: 0;
    font-size: 13px;
    line-height: 1.6;
    list-style: none;
  }

  li {
    display: grid;
    grid-template-columns: 16px minmax(0, 1fr);
    gap: 6px;
  }

  li::before {
    width: 4px;
    height: 4px;
    margin-top: calc(0.8em - 2px);
    justify-self: center;
    border-radius: 50%;
    background: currentColor;
    content: '';
  }

  .note {
    margin-top: var(--space-3);
    color: var(--muted);
    font-size: 12.5px;
    white-space: pre-line;
  }
</style>
