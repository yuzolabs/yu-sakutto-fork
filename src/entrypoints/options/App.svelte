<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { browser } from 'wxt/browser';
  import { SHARED_FOLDER_CHANGED_EVENT } from '@/engine/model/folder-offer';
  import { shouldHintBuiltInFallback } from '@/engine/model/suggestion';
  import type { GlossaryEntry } from '@sakutto/core/engine/types';
  import type { SiteAuto, SiteRule } from '@/dom/sites';
  import {
    deleteSiteRule,
    loadSiteRules,
    pageHost,
    saveSiteRule,
    subscribeSiteRules,
  } from '@/dom/sites';
  import type { EngineCapabilities } from '@/shared/capabilities';
  import type { EngineStatus } from '@/shared/engine-status';
  import { hasBuiltInTranslatorUi, isFirefoxBuild } from '@/shared/browser';
  import { openOrFocusExtensionTab } from '@/shared/extension-tabs';
  import { currentUiLanguage, t, tForBrowser, type MessageKey } from '@/shared/i18n';
  import {
    requestCacheClear,
    requestEngineCapabilities,
    isModelProgressMessage,
    requestEngineStatus,
    requestEngineTier,
    requestQualitySample,
  } from '@/shared/messages';
  import { FOLDER_PERMISSION_ERROR } from '@/engine/model/folder-permission';
  import type { QualitySample } from '@/shared/quality';
  import { PLAMO_OFFICIAL_LINKS, PROJECT_LINKS } from '@/shared/plamo-license';
  import type { IdleMinutes, Settings, SettingsPatch, TierPreference } from '@/shared/settings';
  import { isIdleMinutes, isTierPreference } from '@/shared/settings';
  import type { TargetLanguage } from '@/shared/languages';
  import { settleCaptionEnableIntent } from '@/captions/sites';
  import { loadSettings, saveSettings, subscribeSettings } from '@/shared/storage';
  import EngineStatusView from '@/ui/EngineStatus.svelte';
  import GpuDiagnosticView from '@/ui/GpuDiagnostic.svelte';
  import LanguageField from '@/ui/LanguageField.svelte';
  import GlossaryEditor from '@/ui/GlossaryEditor.svelte';
  import ModelFolderSettings from '@/ui/ModelFolderSettings.svelte';
  import ChevronDownIcon from '@lucide/svelte/icons/chevron-down';
  import DownloadIcon from '@lucide/svelte/icons/download';
  import ExternalLinkIcon from '@lucide/svelte/icons/external-link';
  import GlobeIcon from '@lucide/svelte/icons/globe';
  import InfoIcon from '@lucide/svelte/icons/info';
  import KeyboardIcon from '@lucide/svelte/icons/keyboard';
  import LanguagesIcon from '@lucide/svelte/icons/languages';
  import MailIcon from '@lucide/svelte/icons/mail';
  import MessageSquareTextIcon from '@lucide/svelte/icons/message-square-text';
  import PackageIcon from '@lucide/svelte/icons/package';
  import TypeIcon from '@lucide/svelte/icons/type';
  import ModelManager from '@/ui/ModelManager.svelte';
  import { runtimeLabel } from '@/ui/runtime-label';
  import ShortcutSettings from '@/ui/ShortcutSettings.svelte';
  import LocalServerSettings from '@/ui/LocalServerSettings.svelte';
  import AllSitesSetting from './AllSitesSetting.svelte';
  import XBodySetting from '@/ui/XBodySetting.svelte';
  import CaptionSettings from './CaptionSettings.svelte';
  import ComposeSettings from './ComposeSettings.svelte';
  import MailSettings from './MailSettings.svelte';
  import TranslationSettings from './TranslationSettings.svelte';

  type SettingsError = 'load' | 'save' | null;
  type CacheState = 'cleared' | 'failed' | null;

  const licenseLinks = {
    plamoJa: browser.runtime.getURL('/licenses/PLaMo-Community-License-ja.txt'),
    plamoEn: browser.runtime.getURL('/licenses/PLaMo-Community-License-en.txt'),
    mit: browser.runtime.getURL('/licenses/LICENSE.txt'),
    notice: browser.runtime.getURL('/licenses/NOTICE.txt'),
  };

  const SECTIONS = [
    { id: 's-translate', label: 'optionsNavTranslate', icon: LanguagesIcon },
    { id: 's-sites', label: 'optionsNavSites', icon: GlobeIcon },
    { id: 's-compose', label: 'optionsNavCompose', icon: MessageSquareTextIcon },
    { id: 's-media', label: 'optionsNavMedia', icon: MailIcon },
    { id: 's-shortcuts', label: 'shortcutHeading', icon: KeyboardIcon },
    { id: 's-model', label: 'modelHeading', icon: PackageIcon },
    { id: 's-about', label: 'optionsNavAbout', icon: InfoIcon },
  ] as const satisfies readonly { id: string; label: MessageKey; icon: typeof LanguagesIcon }[];

  const PANE_OF_ANCHOR: Readonly<Record<string, string>> = {
    'all-sites': 's-sites',
    'engine-settings': 's-model',
    'model-folder': 's-model',
  };

  const officialLinks = PLAMO_OFFICIAL_LINKS;
  const projectLinks = PROJECT_LINKS;
  const licenseList = [
    { href: officialLinks.licenseJa, label: 'plamoOfficialLicenseJa' },
    { href: officialLinks.licenseEn, label: 'plamoOfficialLicenseEn' },
    { href: officialLinks.registration, label: 'plamoRegistrationLink' },
    { href: licenseLinks.plamoJa, label: 'licensePlaMoJa' },
    { href: licenseLinks.plamoEn, label: 'licensePlaMoEn' },
    { href: licenseLinks.mit, label: 'licenseMit' },
    { href: licenseLinks.notice, label: 'licenseNotice' },
  ] as const satisfies readonly { href: string; label: MessageKey }[];

  let settings = $state<Settings | null>(null);
  let settingsError = $state<SettingsError>(null);
  let uiLanguage = $state(currentUiLanguage());
  let rules = $state<Record<string, SiteRule>>({});
  let loadId = 0;
  let hostInput = $state('');
  let hostError = $state(false);
  let addSiteDialog = $state<HTMLDialogElement>();
  let glossaryScope = $state('global');
  let permissionError = $state(false);
  let engine = $state<EngineStatus | null>(null);
  let capabilities = $state<EngineCapabilities | null>(null);
  let capabilitiesFailed = $state(false);
  let quality = $state<QualitySample | null>(null);
  let cacheState = $state<CacheState>(null);
  let actionFailed = $state(false);
  let modelMissing = $state(false);
  let activeSection = $state<string>('s-translate');

  let siteList = $derived(
    Object.values(rules).sort((left, right) => left.host.localeCompare(right.host)),
  );
  let glossaryEntries = $derived(
    glossaryScope === 'global'
      ? (settings?.glossary ?? [])
      : (rules[glossaryScope]?.glossary ?? []),
  );
  let showSlow = $derived(
    hasBuiltInTranslatorUi() &&
      shouldHintBuiltInFallback(engine?.tier ?? null, quality?.milliseconds ?? null),
  );
  let engineLine = $derived.by(() => {
    const label = runtimeLabel({
      status: engine,
      pageSimple: false,
      targetLanguage: settings?.targetLanguage ?? 'en',
    });
    return t(label.key, label.substitutions);
  });

  async function updateSettings(patch: SettingsPatch) {
    try {
      settings = await saveSettings(patch);
      settingsError = null;
      if (
        patch.engineSource !== undefined ||
        patch.localServerParallel !== undefined ||
        patch.localServerUrl !== undefined
      ) {
        engine = await requestEngineStatus();
      }
    } catch {
      settingsError = 'save';
    }
  }

  async function loadStoredSettings() {
    try {
      settings = await loadSettings();
      settingsError = null;
    } catch {
      settingsError = 'load';
    }
  }

  /** A link such as the popup's `#all-sites` opens its pane and lands on the setting. */
  async function showLocationHash() {
    const id = decodeURIComponent(location.hash.slice(1));
    const pane = SECTIONS.some((section) => section.id === id) ? id : PANE_OF_ANCHOR[id];
    activeSection = pane ?? 's-translate';
    await tick();
    if (pane && pane !== id) document.getElementById(id)?.scrollIntoView();
    else window.scrollTo(0, 0);
  }

  async function loadRules() {
    const id = ++loadId;
    const next = await loadSiteRules();
    if (id === loadId) rules = next;
  }

  async function patchSite(host: string, patch: Partial<SiteRule>) {
    const current = rules[host];
    if (!current) return;
    await saveSiteRule({ ...current, ...patch, host });
    await loadRules();
  }

  async function changeAuto(host: string, auto: SiteAuto) {
    permissionError = false;
    if (auto === 'always') {
      const granted = await browser.permissions
        .request({ origins: [`https://${host}/*`, `http://${host}/*`] })
        .catch(() => false);
      if (!granted) {
        permissionError = true;
        return;
      }
    }
    const current = rules[host];
    if (!current) return;
    await saveSiteRule({ ...current, auto });
    await loadRules();
  }

  async function addSite() {
    const host = pageHost(`https://${hostInput.trim()}`);
    hostError = host === null;
    if (!host) return;
    const current = rules[host] ?? { host, auto: 'ask' as const };
    await saveSiteRule(current);
    hostInput = '';
    glossaryScope = host;
    addSiteDialog?.close();
    await loadRules();
  }

  async function removeSite(host: string) {
    await deleteSiteRule(host);
    // The glossary editor cannot scope to a rule that no longer exists.
    if (glossaryScope === host) glossaryScope = 'global';
    await loadRules();
  }

  async function saveGlossary(entries: GlossaryEntry[]) {
    if (glossaryScope === 'global') {
      await updateSettings({ glossary: entries });
      return;
    }
    const current = rules[glossaryScope];
    if (!current) return;
    await saveSiteRule({ ...current, host: glossaryScope, glossary: entries });
    await loadRules();
  }

  async function changeTier(event: Event) {
    const select = event.currentTarget as HTMLSelectElement;
    if (!isTierPreference(select.value)) return;
    const tier: TierPreference = select.value;
    await updateSettings({ tier });
    await requestEngineTier(tier);
    engine = await requestEngineStatus();
  }

  async function changeIdle(event: Event) {
    const select = event.currentTarget as HTMLSelectElement;
    const minutes = Number(select.value);
    if (!isIdleMinutes(minutes)) return;
    const idleMinutes: IdleMinutes = minutes;
    await updateSettings({ idleMinutes });
  }

  async function clearCache() {
    cacheState = (await requestCacheClear()) ? 'cleared' : 'failed';
  }

  async function openOnboarding() {
    actionFailed = false;
    if ((await openOrFocusExtensionTab('/onboarding.html')) === null) actionFailed = true;
  }

  async function openTyped() {
    actionFailed = false;
    try {
      await browser.tabs.create({ url: browser.runtime.getURL('/typed.html') });
    } catch {
      actionFailed = true;
    }
  }

  onMount(() => {
    const unsubscribe = subscribeSettings((next) => {
      settings = next;
      settingsError = null;
    });
    const unsubscribeRules = subscribeSiteRules((next) => {
      rules = next;
    });
    void settleCaptionEnableIntent().then((settled) => {
      if (settled.applied) void loadStoredSettings();
    });
    void loadStoredSettings().then(showLocationHash);
    const onHashChange = () => void showLocationHash();
    window.addEventListener('hashchange', onHashChange);
    void loadRules();
    const refreshEngine = () => {
      void requestEngineStatus().then((status) => {
        if (status) engine = status;
      });
    };
    const onFolderChanged = () => {
      refreshEngine();
    };
    const onMessage = (message: unknown) => {
      if (!isModelProgressMessage(message)) return;
      if (
        message.status.error === FOLDER_PERMISSION_ERROR ||
        message.status.state === 'ready' ||
        message.status.state === 'loaded' ||
        message.status.state === 'loading'
      ) {
        refreshEngine();
      }
    };
    window.addEventListener(SHARED_FOLDER_CHANGED_EVENT, onFolderChanged);
    browser.runtime.onMessage.addListener(onMessage);
    refreshEngine();
    void requestEngineCapabilities().then((value) => {
      capabilities = value;
      capabilitiesFailed = value === null;
    });
    void requestQualitySample().then((sample) => {
      quality = sample;
    });
    return () => {
      unsubscribe();
      unsubscribeRules();
      window.removeEventListener('hashchange', onHashChange);
      window.removeEventListener(SHARED_FOLDER_CHANGED_EVENT, onFolderChanged);
      browser.runtime.onMessage.removeListener(onMessage);
    };
  });
</script>

<div class="page">
  <div class="sidebar-col">
    <nav class="sidebar" aria-label={t('optionsNavLabel')}>
      <div class="brand">
        <img class="app-icon" src="/icon/48.png" alt="" width="24" height="24" />
        <h1 class="icon-text">{t('extensionShortName')}</h1>
      </div>
      <ul>
        {#each SECTIONS as section (section.id)}
          <li>
            <a
              href="#{section.id}"
              aria-current={activeSection === section.id ? 'page' : undefined}
            >
              <section.icon size={20} strokeWidth={1.75} />
              <span class="icon-text">{t(section.label)}</span>
            </a>
          </li>
        {/each}
      </ul>
      <ul class="sidebar-extra">
        <li>
          <button type="button" onclick={openTyped}>
            <TypeIcon size={20} strokeWidth={1.75} />
            <span class="grow icon-text">{t('optionsNavTyped')}</span>
            <ExternalLinkIcon size={14} strokeWidth={1.75} />
          </button>
        </li>
      </ul>
      {#if actionFailed}
        <p class="error" role="alert">{t('errorAction')}</p>
      {/if}
    </nav>
  </div>

  <main class="content">
    <div class="content-inner">
      {#if modelMissing && settings?.engineSource !== 'local-server' && activeSection !== 's-model'}
        <div class="prompt" role="status">
          <DownloadIcon size={20} strokeWidth={1.75} />
          <div class="prompt-text">
            <span class="prompt-title icon-text">{t('optionsModelMissing')}</span>
          </div>
          <a class="button" href="#s-model">{t('optionsOpenModels')}</a>
        </div>
      {/if}
      {#if settingsError === 'save'}
        <p class="error" role="alert">{t('errorSaveSettings')}</p>
      {/if}
      {#if settingsError === 'load'}
        <div class="load-error">
          <p class="error" role="alert">{t('errorSettings')}</p>
          <button class="link-button" type="button" onclick={loadStoredSettings}>
            {t('retry')}
          </button>
        </div>
      {/if}

      <div class="pane" id="pane-s-translate" hidden={activeSection !== 's-translate'}>
        <section aria-labelledby="h-translate">
          <div class="section-head">
            <h2 id="h-translate">{t('optionsNavTranslate')}</h2>
          </div>
          {#if settings}
            <TranslationSettings {settings} {uiLanguage} onChange={updateSettings} />
            <XBodySetting
              checked={settings.translateXBody}
              onChange={(translateXBody) => updateSettings({ translateXBody })}
            />
          {:else if settingsError !== 'load'}
            <p class="muted">{t('statusChecking')}</p>
          {/if}
        </section>
        <section aria-labelledby="h-glossary">
          <div class="section-head">
            <h2 id="h-glossary">{t('glossaryHeading')}</h2>
          </div>
          <div class="group">
            <div class="setting">
              <label class="setting-label" for="glossary-scope">{t('glossaryScopeLabel')}</label>
              <select id="glossary-scope" bind:value={glossaryScope}>
                <option value="global">{t('glossaryGlobal')}</option>
                {#each siteList as rule (rule.host)}
                  <option value={rule.host}>{rule.host}</option>
                {/each}
              </select>
            </div>
            <div class="setting stack">
              <span class="setting-desc" id="glossary-help">{t('glossaryHelp')}</span>
              <GlossaryEditor
                entries={glossaryEntries}
                describedBy="glossary-help"
                onChange={(entries) => void saveGlossary(entries)}
              />
            </div>
          </div>
        </section>
      </div>

      <div class="pane" id="pane-s-sites" hidden={activeSection !== 's-sites'}>
        <section aria-labelledby="h-sites">
          <div class="section-head">
            <h2 id="h-sites">{t('optionsNavSites')}</h2>
          </div>
          <div class="group">
            <AllSitesSetting
              onPermissionDenied={() => {
                permissionError = true;
              }}
            />
            {#if settings}
              <label class="setting">
                <span class="setting-text">
                  <span class="setting-label">{t('githubCodeCommentsOnly')}</span>
                </span>
                <input
                  class="switch"
                  type="checkbox"
                  role="switch"
                  data-sakutto="github-code-comments"
                  checked={settings.githubCodeCommentsOnly}
                  onchange={(event) => {
                    void updateSettings({ githubCodeCommentsOnly: event.currentTarget.checked });
                  }}
                />
              </label>
            {/if}
            <div class="site-rules-block">
              <div class="setting">
                <div class="setting-text">
                  <span class="setting-label">{t('siteRulesHeading')}</span>
                </div>
                <button
                  class="button secondary"
                  type="button"
                  onclick={() => {
                    hostError = false;
                    addSiteDialog?.showModal();
                  }}
                >
                  {t('glossaryAddSite')}
                </button>
              </div>
              {#if siteList.length === 0}
                <p class="site-empty">{t('noSiteRules')}</p>
              {:else}
                <div class="sites-wrap">
                  <table class="sites">
                    <thead>
                      <tr>
                        <th scope="col">{t('siteHostLabel')}</th>
                        <th scope="col">{t('targetLanguageLabel')}</th>
                        <th scope="col">{t('displayLabel')}</th>
                        <th scope="col">{t('siteRuleAutoLabel')}</th>
                        <th scope="col">
                          <span class="visually-hidden">{t('siteRuleRemove')}</span>
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {#each siteList as rule (rule.host)}
                        <tr>
                          <th scope="row" class="site-host">{rule.host}</th>
                          <td class="site-language">
                            <LanguageField
                              value={rule.targetLanguage ?? settings?.targetLanguage ?? 'en'}
                              {uiLanguage}
                              onChange={(language: TargetLanguage) => {
                                void patchSite(rule.host, { targetLanguage: language });
                              }}
                            />
                          </td>
                          <td>
                            <select
                              aria-label={`${rule.host} ${t('displayLabel')}`}
                              value={rule.display ?? settings?.display ?? 'replace'}
                              onchange={(event) => {
                                const select = event.currentTarget as HTMLSelectElement;
                                void patchSite(rule.host, {
                                  display: select.value === 'bilingual' ? 'bilingual' : 'replace',
                                });
                              }}
                            >
                              <option value="replace">{t('displayReplace')}</option>
                              <option value="bilingual">{t('displayBilingual')}</option>
                            </select>
                          </td>
                          <td>
                            <select
                              aria-label={`${rule.host} ${t('siteRuleAutoLabel')}`}
                              value={rule.auto}
                              onchange={(event) => {
                                const select = event.currentTarget as HTMLSelectElement;
                                const auto =
                                  select.value === 'always' || select.value === 'never'
                                    ? select.value
                                    : 'ask';
                                void changeAuto(rule.host, auto);
                              }}
                            >
                              <option value="ask">{t('siteRuleAsk')}</option>
                              <option value="always">{t('siteRuleAlways')}</option>
                              <option value="never">{t('siteRuleNever')}</option>
                            </select>
                          </td>
                          <td>
                            <button
                              class="link-button site-remove"
                              type="button"
                              aria-label={`${rule.host} ${t('siteRuleRemove')}`}
                              onclick={() => {
                                void removeSite(rule.host);
                              }}
                            >
                              {t('siteRuleRemove')}
                            </button>
                          </td>
                        </tr>
                      {/each}
                    </tbody>
                  </table>
                </div>
              {/if}
              {#if permissionError}
                <p class="error site-error" role="alert">{t('errorPermission')}</p>
              {/if}
            </div>
          </div>
          <dialog
            class="options-dialog add-site-dialog"
            bind:this={addSiteDialog}
            aria-labelledby="add-site-title"
            onclick={(event) => {
              if (event.target === addSiteDialog) addSiteDialog?.close();
            }}
          >
            <h3 id="add-site-title">{t('glossaryAddSite')}</h3>
            <form
              class="add-site-form"
              onsubmit={(event) => {
                event.preventDefault();
                void addSite();
              }}
            >
              <input
                type="text"
                bind:value={hostInput}
                aria-label={t('siteHostLabel')}
                placeholder="example.com"
                autocomplete="off"
                spellcheck="false"
              />
              {#if hostError}
                <p class="error" role="alert">{t('siteHostInvalid')}</p>
              {/if}
              <div class="dialog-actions">
                <button
                  class="button secondary"
                  type="button"
                  onclick={() => addSiteDialog?.close()}
                >
                  {t('close')}
                </button>
                <button class="button" type="submit">{t('glossaryAddSite')}</button>
              </div>
            </form>
          </dialog>
        </section>
      </div>

      <div class="pane" id="pane-s-compose" hidden={activeSection !== 's-compose'}>
        <section aria-labelledby="h-compose">
          <div class="section-head">
            <h2 id="h-compose">{t('optionsNavCompose')}</h2>
          </div>
          {#if settings}
            <ComposeSettings {settings} {uiLanguage} onChange={updateSettings} />
          {/if}
        </section>
      </div>

      <div class="pane" id="pane-s-media" hidden={activeSection !== 's-media'}>
        <section aria-labelledby="h-mail">
          <div class="section-head">
            <h2 id="h-mail">{t('optionsNavMail')}</h2>
          </div>
          {#if settings}
            <MailSettings
              {settings}
              {uiLanguage}
              onChange={updateSettings}
              onPermissionDenied={() => {
                permissionError = true;
              }}
            />
          {/if}
        </section>
        <section aria-labelledby="h-captions">
          <div class="section-head">
            <h2 id="h-captions">{t('optionsNavCaptions')}</h2>
          </div>
          {#if settings}
            <CaptionSettings
              {settings}
              onChange={updateSettings}
              onPermissionDenied={() => {
                permissionError = true;
              }}
            />
          {/if}
        </section>
      </div>

      <div class="pane" id="pane-s-shortcuts" hidden={activeSection !== 's-shortcuts'}>
        <section aria-labelledby="h-shortcuts">
          <div class="section-head">
            <h2 id="h-shortcuts">{t('shortcutHeading')}</h2>
          </div>
          <div class="group">
            <ShortcutSettings
              enabled={settings?.shortcutsEnabled}
              onToggle={(command, on) => {
                void updateSettings({ shortcutsEnabled: { [command]: on } });
              }}
            />
          </div>
        </section>
      </div>

      <div class="pane" id="pane-s-model" hidden={activeSection !== 's-model'}>
        <ModelManager
          onMissingChange={(missing) => {
            modelMissing = missing;
          }}
        />
        <section aria-labelledby="h-storage">
          <div class="section-head">
            <h2 id="h-storage">{t('modelStorageHeading')}</h2>
          </div>
          <div class="group padded" aria-labelledby="h-storage">
            <ModelFolderSettings />
            {#if showSlow}
              <p class="muted help">{t('slowDeviceHint')}</p>
            {/if}
            <div class="setting cache-row">
              <div class="setting-text">
                <span class="setting-label">{t('cacheLabel')}</span>
                {#if cacheState === 'cleared'}
                  <span class="setting-desc" role="status">{t('cacheCleared')}</span>
                {:else if cacheState === 'failed'}
                  <span class="error" role="alert">{t('cacheClearFailed')}</span>
                {/if}
              </div>
              <button class="button secondary" type="button" onclick={clearCache}>
                {t('cacheClear')}
              </button>
            </div>
          </div>
        </section>
        <section id="engine-settings" aria-labelledby="h-engine">
          <div class="section-head">
            <h2 id="h-engine">{t('engineHeading')}</h2>
          </div>
          <div class="group padded">
            {#if settings}
              {@const current = settings}
              <LocalServerSettings settings={current} onUpdate={updateSettings}>
                {#snippet builtin()}
                  <div class="engine-rows">
                    <div class="setting">
                      <div class="setting-text">
                        <label class="setting-label" for="engine-tier">{t('tierLabel')}</label>
                      </div>
                      <select id="engine-tier" value={current.tier} onchange={changeTier}>
                        <option value="auto">{t('tierAuto')}</option>
                        <option value="g">{t('tierGpu')}</option>
                        {#if isFirefoxBuild()}
                          <option value="c1">{t('tierCpu1')}</option>
                        {:else}
                          <option value="c8">{t('tierCpu8')}</option>
                          <option value="c4">{t('tierCpu4')}</option>
                        {/if}
                      </select>
                    </div>
                    <div class="setting">
                      <label class="setting-label" for="engine-idle">{t('idleLabel')}</label>
                      <select
                        id="engine-idle"
                        value={String(current.idleMinutes)}
                        onchange={changeIdle}
                      >
                        <option value="1">{t('idle1')}</option>
                        <option value="5">{t('idle5')}</option>
                        <option value="15">{t('idle15')}</option>
                        <option value="0">{t('idleNever')}</option>
                      </select>
                    </div>
                  </div>
                {/snippet}
              </LocalServerSettings>
            {/if}
            <details class="expand-row diag-fold">
              <summary>
                <span>{t('diagHeading')}</span>
                <ChevronDownIcon class="expand-chevron" size={18} strokeWidth={1.75} />
              </summary>
              <div class="expand-body">
                {#if settings?.engineSource === 'local-server'}
                  <dl class="diag">
                    <div>
                      <dt>{t('diagBackend')}</dt>
                      <dd>{t('diagBackendLocalServer')}</dd>
                    </div>
                    <div>
                      <dt>{t('diagConcurrent')}</dt>
                      <dd>
                        {engine?.engineSource === 'local-server'
                          ? (engine.parallel ?? settings.localServerParallel)
                          : settings.localServerParallel}
                      </dd>
                    </div>
                  </dl>
                {:else}
                  <dl class="diag">
                    <div>
                      <dt>{t('diagRuntime')}</dt>
                      <dd class="runtime">{engineLine}</dd>
                    </div>
                    <div>
                      <dt>{t('diagBackend')}</dt>
                      <dd>
                        {engine?.backend === 'webgpu'
                          ? t('diagBackendGpu')
                          : engine?.backend === 'cpu-wasm'
                            ? t('diagBackendCpu')
                            : t('diagBackendUnknown')}
                      </dd>
                    </div>
                    <div>
                      <dt>{t('diagThreads')}</dt>
                      <dd>{engine?.threads ?? '—'}</dd>
                    </div>
                    <div>
                      <dt>{t('diagParallel')}</dt>
                      <dd>{engine?.parallel ?? '—'}</dd>
                    </div>
                  </dl>
                  <p class="muted help">{t('diagRateHint')}</p>
                  <EngineStatusView {capabilities} failed={capabilitiesFailed} detailed />
                  <GpuDiagnosticView diagnostic={engine?.gpuDiagnostic} />
                {/if}
              </div>
            </details>
          </div>
        </section>
      </div>

      <div class="pane" id="pane-s-about" hidden={activeSection !== 's-about'}>
        <section aria-labelledby="h-about">
          <div class="section-head">
            <h2 id="h-about">{t('optionsNavAbout')}</h2>
          </div>
          <div class="group about">
            <div class="setting stack">
              <div class="setting-text">
                <span class="setting-label">{t('privacyHeading')}</span>
                <span class="setting-desc privacy-desc">
                  {t('privacyBody')}
                  <a
                    class="inline-link"
                    href={projectLinks.privacy}
                    target="_blank"
                    rel="noreferrer"
                  >
                    {t('privacyPolicyLink')}
                  </a>
                </span>
              </div>
            </div>
            <details class="expand-row">
              <summary>
                <span>{t('privacyNetworkHeading')}</span>
                <ChevronDownIcon class="expand-chevron" size={18} strokeWidth={1.75} />
              </summary>
              <div class="expand-body">
                <p>{tForBrowser('privacyDestinations', 'privacyDestinationsFirefox')}</p>
              </div>
            </details>
            <details class="expand-row">
              <summary>
                <span>{t('onboardingCommercialHeading')}</span>
                <ChevronDownIcon class="expand-chevron" size={18} strokeWidth={1.75} />
              </summary>
              <div class="expand-body">
                <div class="terms">
                  <div>
                    <h4>{t('onboardingPersonalHeading')}</h4>
                    <p class="muted">{t('onboardingPersonalBody')}</p>
                  </div>
                  <div>
                    <h4>{t('onboardingCommercialHeading2')}</h4>
                    <p class="muted">{t('onboardingCommercialBody')}</p>
                    <ul class="conditions">
                      <li>{t('onboardingCommercialRegistration')}</li>
                      <li>{t('onboardingCommercialRevenue')}</li>
                    </ul>
                  </div>
                  <div>
                    <h4>{t('onboardingCommercialUnmetHeading')}</h4>
                    <p class="muted">{t('onboardingCommercialUnmetBody')}</p>
                  </div>
                  <p class="muted">{t('onboardingAgeNotice')}</p>
                  <p class="muted">{t('licenseModelNote')}</p>
                </div>
              </div>
            </details>
            <details class="expand-row">
              <summary>
                <span>{t('onboardingOtherLicenses')}</span>
                <ChevronDownIcon class="expand-chevron" size={18} strokeWidth={1.75} />
              </summary>
              <div class="expand-body">
                <ul class="license-links">
                  {#each licenseList as link (link.href)}
                    <li>
                      <a class="inline-link" href={link.href} target="_blank" rel="noreferrer">
                        {t(link.label)}
                      </a>
                    </li>
                  {/each}
                </ul>
              </div>
            </details>
            <a class="link-row" href={projectLinks.source} target="_blank" rel="noreferrer">
              <span>{t('sourceCodeLink')}</span>
              <ExternalLinkIcon class="link-row-icon" size={18} strokeWidth={1.75} />
            </a>
            <button class="link-row" type="button" onclick={openOnboarding}>
              <span>{t('optionsOnboardingLabel')}</span>
              <ExternalLinkIcon class="link-row-icon" size={18} strokeWidth={1.75} />
            </button>
          </div>
        </section>
        <footer class="footer">
          <p class="notice">{t('machineTranslationNotice')}</p>
          <p class="notice">{t('unofficialNotice')}</p>
        </footer>
      </div>
    </div>
  </main>

  <div class="spacer" aria-hidden="true"></div>
</div>

<style>
  .page {
    display: flex;
    min-height: 100vh;
  }

  .sidebar-col {
    flex: 1 1 0;
    min-width: 266px;
  }

  .sidebar {
    position: sticky;
    top: 0;
    display: flex;
    flex-direction: column;
    gap: 8px;
    width: 266px;
    height: 100vh;
    padding: 0 3px var(--space-4) 0;
    overflow-y: auto;
  }

  .brand {
    display: flex;
    align-items: center;
    gap: var(--space-3);
    min-height: 56px;
    padding: 0 16px 0 23px;
  }

  .app-icon {
    flex: none;
    border-radius: 6px;
  }

  h1 {
    font-size: 22px;
    font-weight: 500;
    letter-spacing: 0.25px;
    line-height: 1.3;
  }

  .sidebar ul {
    display: grid;
    gap: 2px;
  }

  .sidebar-extra {
    margin-top: 6px;
    padding-top: 8px;
    border-top: 1px solid var(--opt-separator);
  }

  .sidebar a,
  .sidebar button {
    display: flex;
    align-items: center;
    gap: 20px;
    width: 100%;
    min-height: 40px;
    padding: 0 16px 0 23px;
    border: 0;
    border-radius: 0 100px 100px 0;
    background: none;
    color: var(--opt-text);
    font-size: 14px;
    font-weight: 500;
    text-align: left;
    text-decoration: none;
  }

  .sidebar a:hover,
  .sidebar button:hover {
    background: var(--opt-hover);
  }

  .sidebar a > :global(.lucide-icon),
  .sidebar button > :global(.lucide-icon) {
    color: var(--opt-muted);
  }

  .sidebar a[aria-current='page'] {
    background: color-mix(in srgb, var(--accent) 10%, transparent);
    color: var(--accent-strong);
    font-weight: 500;
  }

  .sidebar a[aria-current='page'] > :global(.lucide-icon) {
    color: var(--accent-strong);
  }

  .sidebar button > :global(.lucide-icon:last-child) {
    color: var(--opt-muted);
  }

  .grow {
    flex: 1;
  }

  .content {
    flex: 1 1 708px;
    min-width: 0;
    display: flex;
    justify-content: center;
  }

  .content-inner {
    display: grid;
    align-content: start;
    gap: 16px;
    width: min(680px, calc(100% - 40px));
    padding: 24px 0 var(--space-6);
  }

  .spacer {
    flex: 1 1 0;
    min-width: 0;
  }

  .prompt {
    display: flex;
    align-items: center;
    gap: 16px;
    min-height: 60px;
    padding: 12px 20px;
    border-radius: var(--opt-card-radius);
    background: var(--opt-card-bg);
    box-shadow: var(--opt-card-shadow);
  }

  .prompt > :global(.lucide-icon) {
    color: var(--opt-muted);
  }

  .prompt-text {
    display: grid;
    flex: 1;
    gap: 2px;
  }

  .prompt-title {
    font-size: 13px;
    line-height: 20px;
  }

  .prompt .button {
    min-height: 36px;
    padding: 0 16px;
    border-radius: 100px;
    font-size: 13px;
    font-weight: 500;
    text-decoration: none;
  }

  .pane {
    display: grid;
    gap: 20px;
  }

  .pane[hidden] {
    display: none;
  }

  section {
    display: grid;
    gap: 12px;
    scroll-margin-top: var(--space-5);
  }

  .section-head {
    display: grid;
    gap: 2px;
    padding-top: 8px;
  }

  h2 {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    color: var(--opt-text);
    font-size: 14px;
    font-weight: 400;
    line-height: 20px;
  }

  h2 > :global(.lucide-icon) {
    color: var(--muted);
  }

  .group.padded {
    gap: 0;
  }

  .group.padded > * + * {
    border-top: 0;
  }

  .site-rules-block {
    display: grid;
  }

  .site-empty {
    padding: 0 20px 14px 36px;
    color: var(--opt-muted);
    font-size: 13px;
    line-height: 20px;
  }

  .sites-wrap {
    padding: 0 20px 12px;
  }

  .site-error {
    padding: 0 20px 12px;
  }

  .add-site-dialog h3 {
    margin: 0 0 12px;
    font-size: 15px;
    font-weight: 500;
  }

  .add-site-form {
    display: grid;
    gap: 8px;
  }

  .add-site-form input {
    width: 100%;
    height: 36px;
    padding: 0 10px;
    border: 1px solid var(--opt-control-border);
    border-radius: 8px;
    background: transparent;
    color: var(--opt-text);
    font: inherit;
    font-size: 13px;
  }

  .add-site-form input:focus-visible {
    border-color: var(--accent);
    outline: 2px solid color-mix(in srgb, var(--accent) 35%, transparent);
    outline-offset: 0;
  }

  .sites {
    width: 100%;
    border-collapse: collapse;
  }

  .sites th,
  .sites td {
    padding: 6px 8px 6px 0;
    text-align: left;
    vertical-align: middle;
  }

  .sites thead th {
    color: var(--muted);
    font-size: 11.5px;
    font-weight: 600;
  }

  .sites .site-host {
    font-weight: 600;
    overflow-wrap: anywhere;
  }

  .sites select,
  .site-language :global(select) {
    width: 100%;
    min-width: 0;
    height: 32px;
    padding: 0 26px 0 10px;
    border: 1px solid var(--opt-control-border);
    border-radius: 8px;
    background-color: transparent;
    background-image: var(--opt-select-arrow);
    background-position: calc(100% - 11px) 50%;
    background-repeat: no-repeat;
    background-size: 6px 4px;
    color: var(--opt-text);
    font-size: 13px;
    appearance: none;
    cursor: pointer;
  }

  .site-language :global(.field > span) {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip: rect(0 0 0 0);
  }

  .load-error {
    display: flex;
    align-items: center;
    gap: var(--space-3);
  }

  .visually-hidden {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip: rect(0 0 0 0);
  }

  .cache-row {
    border-top: 1px solid var(--opt-separator) !important;
  }

  .engine-rows {
    display: grid;
    border-top: 1px solid var(--opt-separator);
  }

  .engine-rows .setting + .setting {
    border-top: 1px solid var(--opt-separator);
  }

  .group.padded > .help {
    padding: 0 20px 12px;
  }

  .diag-fold {
    border-top: 1px solid var(--opt-separator) !important;
  }

  .diag {
    display: grid;
    gap: var(--space-2);
    margin: var(--space-3) 0;
  }

  .diag div {
    display: flex;
    justify-content: space-between;
    gap: var(--space-3);
  }

  .diag dt {
    color: var(--muted);
  }

  .diag dd {
    margin: 0;
    text-align: right;
    font-variant-numeric: tabular-nums;
  }

  .diag .runtime {
    white-space: pre-line;
  }

  .about p {
    white-space: pre-line;
  }

  .privacy-desc {
    white-space: normal;
  }

  h4 {
    margin: 0 0 var(--space-1);
    font-size: 13px;
  }

  .terms {
    display: grid;
    gap: var(--space-3);
    margin-top: var(--space-2);
  }

  .terms .conditions {
    display: grid;
    gap: var(--space-1);
    margin-top: var(--space-2);
    padding-left: 18px;
    list-style: disc;
  }

  .license-links {
    display: grid;
    gap: 6px;
    padding-left: 18px;
    list-style: disc;
  }

  .footer {
    display: grid;
    gap: 2px;
  }

  .footer .notice {
    color: var(--opt-muted);
    font-size: 12px;
    line-height: 1.6;
    white-space: pre-line;
  }

  @media (max-width: 860px) {
    .page {
      flex-direction: column;
    }

    .sidebar-col {
      flex: none;
      min-width: 0;
    }

    .sidebar {
      position: static;
      width: auto;
      height: auto;
      padding-right: 0;
    }

    .sidebar ul {
      display: flex;
      flex-wrap: wrap;
    }

    .sidebar a,
    .sidebar button {
      width: auto;
      gap: 8px;
      padding: 0 14px;
      border-radius: 999px;
    }

    .content {
      flex: none;
    }

    .content-inner {
      padding-top: 20px;
    }

    .spacer {
      display: none;
    }
  }
</style>
