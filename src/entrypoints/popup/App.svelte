<script lang="ts">
  import { readRuntimeLastError } from '@/shared/runtime-last-error';
  import { onMount, tick } from 'svelte';
  import { browser } from 'wxt/browser';
  import { DEFAULT_MODEL_ID, HIGH_QUALITY_MODEL_ID, getModel } from '@sakutto/models/catalog';
  import { sharedFolderSettingsHref } from '@/engine/model/folder-offer';
  import { shouldSuggestHighQuality } from '@/engine/model/suggestion';
  import {
    modelNeedsDownload,
    sharedFolderNeedsUserAction,
    shouldShowModelDownloadGate,
    translationStartBlocked,
    type EngineStatus,
    type ModelStatus,
  } from '@/shared/engine-status';
  import { sharedFolderNeedsPermission } from '@/engine/model/folder-status';
  import {
    queryStoredFolderPermission,
    sharedFolderPickerAvailable,
  } from '@/engine/model/shared-folder';
  import { hasLicenseConsent } from '@/shared/agreement';
  import { openOrFocusExtensionTab } from '@/shared/extension-tabs';
  import { currentUiLanguage, t, type MessageKey } from '@/shared/i18n';
  import {
    isModelProgressMessage,
    requestEngineStatus,
    requestEngineWarm,
    requestModelDownload,
    requestResumeFolderGrantPending,
    requestPageCommand,
    requestPageState,
    requestQualitySample,
    requestShortcutSnapshot,
    type PageViewState,
    type ShortcutQueryResult,
  } from '@/shared/messages';
  import { ensureContentScript, startRegionSelection } from '@/shared/page-bridge';
  import type { QualitySample } from '@/shared/quality';
  import { DEFAULT_SETTINGS, type Settings } from '@/shared/settings';
  import { loadSettings, saveSettings, subscribeSettings } from '@/shared/storage';
  import { readFolderGrantPending } from '@/shared/folder-grant-pending';
  import {
    isPdfInspectResult,
    isPdfOpenResult,
    looksLikePdfUrl,
    type PdfInspectRequest,
    type PdfOpenRequest,
    type PdfOpenReason,
  } from '@/shared/pdf';
  import {
    loadSiteRule,
    pageHost,
    siteAccessOrigins,
    saveSiteRule,
    subscribeSiteRules,
    type SiteRule,
  } from '@/dom/sites';
  import { hostMatchesCaptionCustom } from '@/captions/custom-hosts';
  import {
    isCaptionAutoHost,
    resolveCaptionToggle,
    settleCaptionEnableIntent,
  } from '@/captions/sites';
  import {
    allSitesGrantCoversOrigins,
    hasAllSitesAccess,
    requestAllSitesAccess,
    syncAllSitesContentScripts,
  } from '@/dom/all-sites';
  import {
    clearMailEnableIntent,
    hasMailOriginAccess,
    isMailHost,
    markMailEnableIntent,
    requestMailHostAccess,
    settleMailEnableIntent,
    syncMailContentScripts,
  } from '@/dom/mail-sites';
  import { hasBuiltInTranslatorUi } from '@/shared/browser';
  import {
    effectivePageTarget,
    isChromeOnlyLanguage,
    type TargetLanguage,
  } from '@/shared/languages';
  import { advanceModelStatus } from '@/shared/model-progress';
  import { openShortcutEditor } from '@/shared/shortcut-editor';
  import {
    SHORTCUT_COMMANDS,
    ariaShortcut,
    boundShortcut,
    defaultShortcuts,
    displayShortcut,
    type ShortcutCommand,
  } from '@/shared/shortcuts';
  import { SHARED_FOLDER_CHANGED_EVENT } from '@/engine/model/folder-offer';
  import { FOLDER_PERMISSION_ERROR } from '@/engine/model/folder-permission';
  import { readDeviceHeadroom, type DeviceHeadroom } from '@/ui/device-headroom';
  import LanguageField from '@/ui/LanguageField.svelte';
  import { runtimeLabel } from '@/ui/runtime-label';
  import { formatRate } from '@/dom/throughput';

  type SettingsError = 'load' | 'save' | null;

  /** The same command descriptions as the Settings list and the browser's shortcut page. */
  const SHORTCUT_ROWS: readonly { label: MessageKey; command: ShortcutCommand }[] = [
    { label: 'commandTranslate', command: 'translate-page' },
    { label: 'commandBilingual', command: 'toggle-bilingual' },
    { label: 'commandSelection', command: 'translate-selection' },
    { label: 'commandCompose', command: 'translate-compose' },
  ];

  const DISPLAY_OPTIONS = ['replace', 'bilingual'] as const;

  let settings = $state<Settings | null>(null);
  let settingsError = $state<SettingsError>(null);
  let uiLanguage = $state(currentUiLanguage());
  let tabId = $state<number | undefined>(undefined);
  let pageUrl = $state('');
  let host = $state<string | null>(null);
  let rule = $state<SiteRule | null>(null);
  let view = $state<PageViewState | null>(null);
  let pageReady = $state(false);
  /** False until the first look at the tab, so the page note does not flash before the button. */
  let pageKnown = $state(false);
  let pageMessage = $state<'ready' | 'unsupported' | 'unread'>('unsupported');
  let commandBusy = $state(false);
  let permissionError = $state(false);
  let captionPermissionError = $state(false);
  let mailAccessGranted = $state<boolean | null>(null);
  let mailPermissionError = $state(false);
  let mailPermissionBusy = $state(false);
  let allSitesGranted = $state<boolean | null>(null);
  let pdfUrl = $state('');
  let pdfBusy = $state(false);
  let pdfFailed = $state(false);
  let pdfFailReason = $state<PdfOpenReason | null>(null);
  let engine = $state<EngineStatus | null>(null);
  let engineStatusError = $state(false);
  let engineAnswered = $state(false);
  /** True after an activation-driven grant attempt failed in the popup. */
  let pendingFolderGrant = $state(false);
  let folderEnableBusy = $state(false);
  let modelMark = $state<ModelStatus | null>(null);
  let quality = $state<QualitySample | null>(null);
  let headroom = $state<DeviceHeadroom | null>(null);
  let shortcuts = $state<ShortcutQueryResult | null>(null);
  let shortcutError = $state(false);
  /** The shortcut list takes the popup over instead of lengthening it. */
  let showKeys = $state(false);
  let keysBack = $state<HTMLButtonElement | null>(null);
  let keysRow = $state<HTMLButtonElement | null>(null);
  let showAllSitesHint = $derived(
    allSitesGranted === false && host !== null && pdfUrl.length === 0,
  );

  /**
   * The key each browser command currently owns. Before the first answer, manifest
   * suggestions are placeholders. An empty browser binding has no in-page substitute.
   */
  let bound = $derived.by((): Record<ShortcutCommand, string> => {
    const enabled = settings?.shortcutsEnabled;
    const next: Record<ShortcutCommand, string> = { ...defaultShortcuts() };
    for (const command of SHORTCUT_COMMANDS) {
      next[command] = boundShortcut(shortcuts?.snapshot ?? null, command, {
        enabled: enabled?.[command] !== false,
      });
    }
    return next;
  });
  /**
   * Every page command keeps its row so the list does not change shape; a command without a
   * key shows why instead of a key. A PDF tab shows the reader instead of page translation,
   * so none of the page commands apply there and the list stays hidden.
   */
  let shortcutRows = $derived(
    SHORTCUT_ROWS.map((row) => {
      const shortcut = bound[row.command];
      const off = settings?.shortcutsEnabled?.[row.command] === false;
      return {
        command: row.command,
        text: t(row.label),
        key: shortcut.length > 0 ? displayShortcut(shortcut) : null,
        missing: off ? t('shortcutOff') : t('shortcutUnset'),
      };
    }),
  );
  let showShortcuts = $derived(pdfUrl.length === 0);
  let toggleKeys = $derived(ariaShortcut(bound['translate-page']) ?? undefined);

  let targetLanguage = $derived(
    effectivePageTarget(settings?.targetLanguage ?? 'en', rule?.targetLanguage),
  );
  let display = $derived(rule?.display ?? settings?.display ?? 'replace');
  let translated = $derived(view?.active === true);
  let needsMailAccess = $derived(
    settings?.gmailTranslateBanner === true &&
      host !== null &&
      isMailHost(host) &&
      mailAccessGranted === false,
  );
  /**
   * X post translation owns this x.com tab: the page button stops and resumes it, and the
   * progress counts post text, notes and Articles rather than the whole page.
   */
  let xBodyMode = $derived(view?.scope === 'x-body');
  let primaryLabel = $derived(
    xBodyMode
      ? translated
        ? t('xBodyStop')
        : t('xBodyResume')
      : translated
        ? t('restoreThisPage')
        : t('translateThisPage'),
  );
  let folderNeedsPermission = $derived(sharedFolderNeedsPermission(engine?.sharedFolder));
  let showPendingFolderGrant = $derived(pendingFolderGrant && sharedFolderNeedsUserAction(engine));
  /**
   * The toolbar button starts a page translation, so it waits for the model the same way
   * the onboarding card does. Restoring an already translated page is always allowed, and
   * a Chrome-only target never needed PLaMo in the first place. An unknown status (the
   * first moment of the popup, or a host that did not answer) keeps the button as it is
   * rather than locking it on a guess.
   */
  let canStart = $derived(
    translated ||
      (hasBuiltInTranslatorUi() && isChromeOnlyLanguage(targetLanguage)) ||
      // A folder-only install can show the permission error before the reader clicks.
      // Keep the button usable so that click can renew the grant instead of requiring a
      // second click on the separate restore card.
      folderNeedsPermission ||
      !translationStartBlocked(engine ?? (modelMark ? { model: modelMark } : null)),
  );
  let modelNeedsInstall = $derived(
    modelNeedsDownload(engine ?? (modelMark ? { model: modelMark } : null)),
  );
  let canChooseFolder = $derived(
    sharedFolderPickerAvailable() || engine?.sharedFolder?.supported === true,
  );
  let showDownloadGate = $derived(
    !canStart && shouldShowModelDownloadGate(engine ?? (modelMark ? { model: modelMark } : null)),
  );
  /**
   * Chrome sizes the popup to its content. Until the first answers arrive, the usual layout
   * (model installed, a normal page) is laid out hidden, so the popup opens at its usual
   * height instead of growing or showing controls that the answers then remove.
   */
  let layoutSettled = $derived(
    engineAnswered && (settings !== null || settingsError !== null) && pageKnown,
  );
  let shownSettings = $derived(settings ?? (layoutSettled ? null : DEFAULT_SETTINGS));
  /** Nothing else in the popup can be used until the model or the folder grant is sorted out. */
  let gateOnly = $derived((showDownloadGate && pdfUrl.length === 0) || showPendingFolderGrant);
  let downloadPercent = $derived(
    engine?.model.state === 'downloading'
      ? Math.max(0, Math.min(100, Math.round(engine.model.progress * 100)))
      : 0,
  );
  let hasNotes = $derived(
    engine?.modelFallback === true ||
      engine?.engineSource === 'local-server' ||
      view?.targetAdjusted === true ||
      view?.sameLanguage === true ||
      xBodyMode,
  );
  let engineLabel = $derived(
    runtimeLabel({
      status: engine,
      pageSimple: view?.active === true && view.engine === 'chrome',
      targetLanguage,
    }),
  );
  let engineText = $derived(
    !engine && engineStatusError
      ? t('runtimeError')
      : t(engineLabel.key, engineLabel.substitutions),
  );
  /** The dot beside the engine line: translating is possible, possible after a GPU failure, or not yet. */
  let engineTone = $derived.by((): 'ok' | 'warn' | 'none' => {
    if (!engine) return 'none';
    const key: string = engineLabel.key;
    if (key.startsWith('runtimePlamoGpuFallback')) return 'warn';
    if (key.startsWith('runtimePlamo') || key === 'runtimeChrome' || key === 'runtimeLocalServer') {
      return 'ok';
    }
    return 'none';
  });
  /** How far the page translation is while segments are still pending. */
  let paused = $derived(view?.paused === true);
  let progress = $derived(
    view?.active === true && view.total > 0 && (view.pending > 0 || paused)
      ? { done: Math.min(view.total, Math.floor(view.done)), total: view.total }
      : null,
  );
  let showPauseResume = $derived(
    !xBodyMode && view?.active === true && view.total > 0 && (view.pending > 0 || paused),
  );
  /** Announced four times over a translation rather than on every poll. */
  let progressSpoken = $derived.by(() => {
    if (!progress) return '';
    const quarter = Math.floor((progress.done / progress.total) * 4);
    return t(paused ? 'pagePausedProgress' : xBodyMode ? 'xBodyProgress' : 'pageProgress', [
      String(Math.floor((quarter * progress.total) / 4)),
      String(progress.total),
    ]);
  });
  let pageRateText = $derived.by(() => {
    if (view?.active !== true) return '';
    const tokens = view.tokensPerSecond ?? view.lastTokensPerSecond ?? null;
    const segments = view.segmentsPerSecond ?? view.lastSegmentsPerSecond ?? null;
    if (tokens === null || segments === null) return '';
    return t('pageRate', [formatRate(tokens), formatRate(segments)]);
  });
  /** Shown on the main button once the browser has said which key is bound, never a guess. */
  let translateKey = $derived(
    shortcuts?.snapshot && bound['translate-page'].length > 0
      ? displayShortcut(bound['translate-page'])
      : null,
  );
  /** Something failed or needs reading; a suggestion waits until it is gone. */
  let hasAlert = $derived(
    hasNotes ||
      pageMessage === 'unread' ||
      permissionError ||
      captionPermissionError ||
      mailPermissionError ||
      pdfFailed ||
      settingsError !== null,
  );
  let offer = $derived(
    settings !== null &&
      shouldSuggestHighQuality({
        tier: engine?.tier ?? null,
        paragraphMs: quality?.milliseconds ?? null,
        deviceMemoryGb: headroom?.deviceMemoryGb ?? null,
        freeStorageBytes: headroom?.freeStorageBytes ?? null,
        maxBufferSize: headroom?.maxBufferSize ?? null,
        modelBytes: getModel(HIGH_QUALITY_MODEL_ID).size,
        dismissed: settings.highQualityDismissed,
        usingHighQuality: engine?.model.id === HIGH_QUALITY_MODEL_ID && engine.plamoReady,
      }),
  );

  async function refreshSettings() {
    try {
      settings = await loadSettings();
      settingsError = null;
    } catch {
      settingsError = 'load';
    }
  }

  async function readAllSitesGrant(): Promise<void> {
    allSitesGranted = await hasAllSitesAccess();
  }

  async function refreshPage() {
    permissionError = false;
    mailPermissionError = false;
    mailAccessGranted = null;
    pdfFailed = false;
    pdfFailReason = null;
    try {
      const tabs = await browser.tabs.query({ active: true, currentWindow: true });
      const tab = tabs[0];
      tabId = tab?.id;
      pageUrl = tab?.url ?? '';
      // A PDF tab shows Chrome's own viewer, which no content script can reach, so the popup
      // offers the reader instead of the page controls. Paths that omit `.pdf` still count
      // when the live document or the response is `application/pdf`.
      pdfUrl = tab?.url && looksLikePdfUrl(tab.url) ? tab.url : '';
      if (pdfUrl.length === 0 && tabId !== undefined) {
        const inspected: unknown = await browser.runtime.sendMessage({
          type: 'pdf:inspect',
          tabId,
        } satisfies PdfInspectRequest);
        if (isPdfInspectResult(inspected) && inspected.pdf) pdfUrl = tab?.url ?? '';
      }
      host = pageUrl ? pageHost(pageUrl) : null;
      pageReady = tabId !== undefined && host !== null;
      if (host && isMailHost(host)) mailAccessGranted = await hasMailOriginAccess(host);
      if (pdfUrl.length > 0) {
        view = null;
        rule = null;
        pageMessage = 'ready';
        pageReady = true;
        return;
      }
      if (!pageReady || !host || tabId === undefined) {
        view = null;
        rule = null;
        pageMessage = 'unsupported';
        return;
      }
      pageMessage = 'ready';
      await ensureContentScript(tabId);
      const [nextRule, nextView] = await Promise.all([loadSiteRule(host), requestPageState(tabId)]);
      rule = nextRule;
      view = nextView;
    } catch {
      pageReady = false;
      pageMessage = 'unread';
    } finally {
      pageKnown = true;
    }
  }

  function rememberModel(status: ModelStatus | null): ModelStatus | null {
    if (!status) return modelMark;
    const next = advanceModelStatus(modelMark, status);
    modelMark = next;
    return next;
  }

  const ENGINE_STATUS_RETRY_MS = 1000;
  const ENGINE_STATUS_RETRY_LIMIT = 4;
  const ENGINE_STATUS_POLL_MS = 900;
  let engineRetryCount = 0;
  let engineRefreshTimer = 0;
  let engineRequestGeneration = 0;
  let popupMounted = false;

  function scheduleEngineRefresh(delayMs: number) {
    if (!popupMounted) return;
    window.clearTimeout(engineRefreshTimer);
    engineRefreshTimer = window.setTimeout(() => {
      engineRefreshTimer = 0;
      void refreshEngine();
    }, delayMs);
  }

  /**
   * A failed status fetch is not a final answer: the offscreen host may still be starting.
   * Retry a few times, then stop saying "checking" and show an error instead. A loading model
   * keeps polling until the host says it is usable, so the popup cannot stay on "waiting".
   */
  async function refreshEngine(): Promise<boolean> {
    window.clearTimeout(engineRefreshTimer);
    engineRefreshTimer = 0;
    const generation = ++engineRequestGeneration;
    const next = await requestEngineStatus();
    if (generation !== engineRequestGeneration) return false;
    engineAnswered = true;

    if (!next) {
      engineStatusError = false;
      if (engineRetryCount < ENGINE_STATUS_RETRY_LIMIT) {
        engineRetryCount += 1;
        scheduleEngineRefresh(ENGINE_STATUS_RETRY_MS);
      } else {
        engineStatusError = true;
      }
      return false;
    }

    engineRetryCount = 0;
    engineStatusError = false;
    engine = { ...next, model: rememberModel(next.model) ?? next.model };
    void refreshFolderGrantPending();
    if (next.model.state === 'loading') scheduleEngineRefresh(ENGINE_STATUS_POLL_MS);
    return true;
  }

  function applyProgress(status: ModelStatus) {
    if (
      status.error === FOLDER_PERMISSION_ERROR ||
      status.state === 'ready' ||
      status.state === 'loaded' ||
      status.state === 'loading'
    ) {
      // Re-query the full engine snapshot. Patching only `model` leaves
      // `plamoReady` / `sharedFolder` stale, so the popup stays on "waiting".
      void refreshEngine();
      return;
    }
    const next = rememberModel(status);
    if (!next) return;
    if (engine && engine.model.id === next.id) {
      engine = { ...engine, model: next };
      // Backend and plamoReady can change under the same model id (notably WebGPU falling
      // back to the CPU), so re-query instead of patching only the model field.
      if (next.state === 'loaded' || next.state === 'ready') void refreshEngine();
      return;
    }
    void refreshEngine();
  }

  async function rememberSite(patch: Partial<SiteRule>) {
    if (!host) return;
    try {
      const current = await loadSiteRule(host);
      rule = await saveSiteRule({ ...current, ...patch, host });
      settingsError = null;
    } catch {
      settingsError = 'save';
    }
  }

  async function changeTarget(language: TargetLanguage) {
    void ensureFolderPermissionForAction();
    try {
      settings = await saveSettings({ targetLanguage: language });
      if (host && rule?.targetLanguage !== undefined) {
        const current = await loadSiteRule(host);
        const next = { ...current, host };
        delete next.targetLanguage;
        rule = await saveSiteRule(next);
      }
      settingsError = null;
    } catch {
      settingsError = 'save';
    }
  }

  /**
   * A popup click is a user gesture, so a dormant folder grant can be renewed here without
   * sending the reader to Settings. A query that is already granted costs no prompt and no
   * reload. This only runs for a page action that is about to read the folder.
   */
  interface FolderActionAccess {
    allowed: boolean;
    /** True when resuming a deferred command already performed the page action. */
    resumed: boolean;
  }

  async function ensureFolderPermissionForAction(): Promise<FolderActionAccess> {
    // The popup may only query. Persistent grant prompts run in the folder-enable tab.
    const permission = await queryStoredFolderPermission().catch(() => null);
    if (permission === 'granted') {
      const resumed = await requestResumeFolderGrantPending();
      return { allowed: true, resumed };
    }
    return { allowed: true, resumed: false };
  }

  /** A restore this soon after a start is the second half of a double click. */
  const START_GUARD_MS = 450;
  let startedAt = 0;

  async function runPageCommand(command: 'pause' | 'resume') {
    if (commandBusy || tabId === undefined || !host) return;
    commandBusy = true;
    try {
      if (!(await ensureContentScript(tabId))) {
        pageReady = false;
        pageMessage = 'unread';
        return;
      }
      view = await requestPageCommand(tabId, command);
    } finally {
      commandBusy = false;
    }
  }

  async function translatePage() {
    if (commandBusy || tabId === undefined || !host) return;
    // The page does not deduplicate `restore`, so the popup must not send one by accident.
    if (view?.active === true) {
      if (performance.now() - startedAt < START_GUARD_MS) return;
    } else {
      startedAt = performance.now();
    }
    commandBusy = true;
    try {
      const access = await ensureFolderPermissionForAction();
      if (!access.allowed) return;
      // The resumed deferred command already toggled the page. Sending another command
      // here would translate twice or restore immediately after the resume.
      if (access.resumed) {
        view = await requestPageState(tabId);
        return;
      }
      if (!(await ensureContentScript(tabId))) {
        pageReady = false;
        pageMessage = 'unread';
        return;
      }
      view = await requestPageCommand(tabId, view?.active ? 'restore' : 'toggle');
    } finally {
      commandBusy = false;
    }
  }

  /** The popup closes so the reader can drag over the page it was covering. */
  async function translateRegion() {
    if (commandBusy || tabId === undefined) return;
    commandBusy = true;
    try {
      const access = await ensureFolderPermissionForAction();
      if (!access.allowed) return;
      if (!(await startRegionSelection(tabId))) {
        pageReady = false;
        pageMessage = 'unread';
        return;
      }
      window.close();
    } finally {
      commandBusy = false;
    }
  }

  /**
   * Opens the PDF the tab shows in the extension's reader.
   *
   * The background reads the bytes, stores them and opens the reader tab, because a popup
   * closes as soon as it loses focus and a fetch from here would be cancelled halfway.
   */
  async function openPdf() {
    if (pdfBusy || tabId === undefined || pdfUrl.length === 0) return;
    pdfBusy = true;
    pdfFailed = false;
    pdfFailReason = null;
    try {
      const response: unknown = await browser.runtime.sendMessage({
        type: 'pdf:open',
        tabId,
      } satisfies PdfOpenRequest);
      if (!isPdfOpenResult(response) || !response.opened) {
        pdfFailed = true;
        pdfFailReason = isPdfOpenResult(response) && !response.opened ? response.reason : null;
      }
    } catch {
      pdfFailed = true;
    } finally {
      pdfBusy = false;
    }
  }

  async function setShowOriginalOnHover(event: Event) {
    const input = event.currentTarget as HTMLInputElement;
    try {
      settings = await saveSettings({ showOriginalOnHover: input.checked });
      settingsError = null;
    } catch {
      settingsError = 'save';
      input.checked = settings?.showOriginalOnHover === true;
    }
  }

  async function setVideoCaptions(event: Event) {
    const input = event.currentTarget as HTMLInputElement;
    captionPermissionError = false;
    // User gesture: resolveCaptionToggle must call permissions.request with no prior pause.
    const result = await resolveCaptionToggle(input.checked);
    input.checked = result.on;
    if (result.denied) {
      captionPermissionError = true;
      return;
    }
    try {
      settings = await saveSettings({ translateVideoCaptions: result.on });
      settingsError = null;
    } catch {
      settingsError = 'save';
      input.checked = settings?.translateVideoCaptions === true;
      return;
    }
    if (
      result.on &&
      tabId !== undefined &&
      host &&
      (isCaptionAutoHost(host) || hostMatchesCaptionCustom(host, settings.captionCustomHosts))
    ) {
      await ensureContentScript(tabId);
    }
  }

  /**
   * One-click opt-in for every http/https page. Chrome closes the popup while the prompt
   * is open; nothing stored depends on this page surviving, because the live permission is
   * the source of truth and the background re-syncs from `permissions.onAdded`.
   * `permissions.request` must be the first awaited call in this click.
   */
  async function enableAllSites() {
    const granted = await requestAllSitesAccess();
    allSitesGranted = granted;
    if (granted) await syncAllSitesContentScripts();
  }

  /**
   * One-click grant for the Gmail/Outlook banner. Chrome closes the popup while its prompt
   * is open, so the background also re-syncs and re-injects when `permissions.onAdded`
   * fires. `permissions.request` must be the first awaited call in this click.
   */
  async function enableMailTranslation() {
    if (mailPermissionBusy) return;
    mailPermissionError = false;
    mailPermissionBusy = true;
    markMailEnableIntent();
    const granted = await requestMailHostAccess();
    if (!granted) {
      mailPermissionBusy = false;
      mailPermissionError = true;
      await clearMailEnableIntent();
      return;
    }
    await syncMailContentScripts();
    await clearMailEnableIntent();
    mailAccessGranted = true;
    if (tabId !== undefined) await ensureContentScript(tabId);
    mailPermissionBusy = false;
  }

  async function setAlways(event: Event) {
    const input = event.currentTarget as HTMLInputElement;
    if (!host) return;
    permissionError = false;
    if (input.checked) {
      const origins = siteAccessOrigins(pageUrl);
      if (!origins) {
        input.checked = false;
        permissionError = true;
        return;
      }
      // A broad all-sites grant already covers these http/https origins and requesting
      // them would still prompt, so the grant alone turns the rule on. Otherwise
      // `permissions.request` stays the first awaited call in this click.
      const granted = allSitesGrantCoversOrigins(origins)
        ? true
        : await browser.permissions.request({ origins }).catch(() => false);
      if (!granted) {
        input.checked = false;
        permissionError = true;
        return;
      }
      await rememberSite({ auto: 'always' });
      return;
    }
    await rememberSite({ auto: 'ask' });
  }

  async function useHighQuality() {
    if (!hasLicenseConsent(settings)) {
      void openOrFocusExtensionTab('/onboarding.html');
      return;
    }
    try {
      await ensureFolderPermissionForAction();
      settings = await saveSettings({ highQualityDismissed: true });
      await requestModelDownload(HIGH_QUALITY_MODEL_ID);
    } catch {
      settingsError = 'save';
    }
  }

  async function refreshFolderGrantPending(): Promise<void> {
    pendingFolderGrant = (await readFolderGrantPending()) !== null;
  }

  /** Re-grants must happen in a tab so Chrome can persist "Allow on every visit". */
  async function enablePendingFolderGrant(): Promise<void> {
    if (folderEnableBusy) return;
    folderEnableBusy = true;
    try {
      await browser.runtime.sendMessage({ type: 'folder:open-enable' }).catch(() => {
        readRuntimeLastError();
      });
      pendingFolderGrant = false;
      window.close();
    } finally {
      folderEnableBusy = false;
    }
  }

  /** Toolbar open is not a user gesture; refresh status only, never auto-show the restore card. */
  async function refreshEngineOnOpen(): Promise<void> {
    await refreshEngine();
    await refreshFolderGrantPending();
  }

  /** Explicit recovery after the shared folder was stopped: no "waiting" without a download. */
  async function downloadMissingModel() {
    const stored = settings ?? (await loadSettings().catch(() => null));
    if (!hasLicenseConsent(stored)) {
      void openOrFocusExtensionTab('/onboarding.html');
      return;
    }
    await ensureFolderPermissionForAction();
    await requestModelDownload(DEFAULT_MODEL_ID);
    await refreshEngine();
  }

  function openModelFolderSettings() {
    void openOrFocusExtensionTab(sharedFolderSettingsHref((path) => browser.runtime.getURL(path)));
  }

  async function dismissHighQuality() {
    try {
      settings = await saveSettings({ highQualityDismissed: true });
    } catch {
      settingsError = 'save';
    }
  }

  function openOptions() {
    void browser.runtime.openOptionsPage().catch(() => {
      readRuntimeLastError();
    });
  }

  /** The Settings page scrolls to the all-sites switch, which explains what the grant changes. */
  function openAllSitesSettings() {
    void openOrFocusExtensionTab(`${browser.runtime.getURL('/options.html')}#all-sites`);
  }

  async function changeShortcuts() {
    shortcutError = !(await openShortcutEditor());
  }

  $effect(() => {
    if (showKeys && (!showShortcuts || gateOnly)) showKeys = false;
  });

  async function openKeys() {
    showKeys = true;
    await tick();
    keysBack?.focus();
  }

  async function closeKeys() {
    showKeys = false;
    await tick();
    keysRow?.focus();
  }

  function openOnboarding() {
    void openOrFocusExtensionTab('/onboarding.html');
  }

  function openTyped() {
    void browser.tabs.create({ url: browser.runtime.getURL('/typed.html') }).catch(() => {
      readRuntimeLastError();
    });
  }

  onMount(() => {
    popupMounted = true;
    const unsubscribe = subscribeSettings((next) => {
      settings = next;
      settingsError = null;
    });
    const unsubscribeRules = subscribeSiteRules(() => {
      void refreshPage();
    });
    const timer = window.setInterval(() => {
      if (tabId === undefined || view?.active !== true || view.pending === 0) return;
      void refreshPage();
    }, 400);
    const onMessage = (message: unknown) => {
      if (!isModelProgressMessage(message)) return;
      applyProgress(message.status);
    };
    const onFolderChanged = () => {
      void refreshEngine();
    };
    browser.runtime.onMessage.addListener(onMessage);
    window.addEventListener(SHARED_FOLDER_CHANGED_EVENT, onFolderChanged);

    void settleCaptionEnableIntent().then((settled) => {
      if (settled.applied) void refreshSettings();
    });
    void settleMailEnableIntent().then((settled) => {
      if (!settled.applied) return;
      void refreshSettings();
      void refreshPage();
    });
    void refreshEngineOnOpen();
    void refreshFolderGrantPending();
    void refreshSettings();
    void readAllSitesGrant();
    void refreshPage();
    void requestEngineWarm();
    void requestQualitySample().then((sample) => {
      quality = sample;
    });
    void readDeviceHeadroom().then((value) => {
      headroom = value;
    });
    const refreshShortcuts = (): void => {
      void requestShortcutSnapshot().then((snapshot) => {
        if (snapshot) shortcuts = snapshot;
      });
    };
    let shortcutRefreshTimer = 0;
    const scheduleShortcutRefresh = (): void => {
      window.clearTimeout(shortcutRefreshTimer);
      shortcutRefreshTimer = window.setTimeout(refreshShortcuts, 80);
    };
    refreshShortcuts();
    window.addEventListener('focus', scheduleShortcutRefresh);
    document.addEventListener('visibilitychange', scheduleShortcutRefresh);

    return () => {
      popupMounted = false;
      window.clearTimeout(engineRefreshTimer);
      unsubscribe();
      unsubscribeRules();
      window.clearInterval(timer);
      browser.runtime.onMessage.removeListener(onMessage);
      window.clearTimeout(shortcutRefreshTimer);
      window.removeEventListener('focus', scheduleShortcutRefresh);
      document.removeEventListener('visibilitychange', scheduleShortcutRefresh);
      window.removeEventListener(SHARED_FOLDER_CHANGED_EVENT, onFolderChanged);
    };
  });
</script>

<main class="popup" class:stopped={xBodyMode && view?.stopped}>
  {#snippet externalIcon()}
    <svg
      class="ext-icon"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="2"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <path d="M15 3h6v6" />
      <path d="M10 14 21 3" />
      <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
    </svg>
  {/snippet}

  <!-- Translated lines only, or each source line with its translation under it. -->
  {#snippet displayGlyph(option: (typeof DISPLAY_OPTIONS)[number])}
    <svg class="glyph" viewBox="0 0 18 14" aria-hidden="true">
      {#if option === 'replace'}
        <rect class="translated" x="0" y="1" width="18" height="2.4" rx="1.2" />
        <rect class="translated" x="0" y="5.8" width="18" height="2.4" rx="1.2" />
        <rect class="translated" x="0" y="10.6" width="11" height="2.4" rx="1.2" />
      {:else}
        <rect class="source" x="0" y="0.4" width="18" height="2" rx="1" />
        <rect class="translated" x="0" y="3.9" width="14" height="2" rx="1" />
        <rect class="source" x="0" y="8.1" width="18" height="2" rx="1" />
        <rect class="translated" x="0" y="11.6" width="10" height="2" rx="1" />
      {/if}
    </svg>
  {/snippet}

  {#if showKeys && showShortcuts && !gateOnly}
    <section class="keys" aria-labelledby="shortcut-heading">
      <div class="keys-head">
        <button
          class="icon-button back"
          type="button"
          aria-label={t('close')}
          title={t('close')}
          bind:this={keysBack}
          onclick={() => void closeKeys()}
        >
          <svg
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
            stroke-linejoin="round"
            aria-hidden="true"
          >
            <path d="m12 19-7-7 7-7" />
            <path d="M19 12H5" />
          </svg>
        </button>
        <h2 class="keys-title" id="shortcut-heading">{t('shortcutHeading')}</h2>
      </div>
      <ul class="shortcut-list">
        {#each shortcutRows as row (row.command)}
          <li>
            {#if row.key}
              <kbd>{row.key}</kbd>
            {:else}
              <span class="key-missing">{row.missing}</span>
            {/if}
            <span>{row.text}</span>
          </li>
        {/each}
      </ul>
      <button class="link-button shortcut-change" type="button" onclick={changeShortcuts}>
        {t('shortcutChange')}
      </button>
      {#if shortcutError}
        <p class="error shortcut-error" role="alert">{t('errorAction')}</p>
      {/if}
    </section>
  {:else}
    <header class="brand">
      <img src="/icon/48.png" alt="" width="32" height="32" />
      <div class="identity">
        <h1>{t('extensionName')}</h1>
        {#if !folderNeedsPermission && !modelNeedsInstall && !gateOnly}
          <p class="status" aria-live="polite">
            {#if engineTone !== 'none'}<span class="dot" class:warn={engineTone === 'warn'}
              ></span>{/if}{engineText}
          </p>
        {/if}
      </div>
      <button
        class="icon-button"
        type="button"
        aria-label={t('openOptions')}
        title={t('openOptions')}
        onclick={openOptions}
      >
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path
            d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"
          />
          <circle cx="12" cy="12" r="3" />
        </svg>
      </button>
    </header>

    {#if gateOnly}
      <div class="card gate" role="status">
        {#if showPendingFolderGrant}
          <button
            class="button hero wrap"
            type="button"
            data-sakutto="popup-folder-enable"
            disabled={folderEnableBusy}
            onclick={() => void enablePendingFolderGrant()}
          >
            <span class="hero-label">{t('popupFolderGrant')}{@render externalIcon()}</span>
          </button>
        {:else if modelNeedsInstall}
          <p class="muted">{t('popupModelMissing')}</p>
          <button
            class="button hero wrap"
            type="button"
            data-sakutto="popup-model-download"
            onclick={() => void downloadMissingModel()}
          >
            <span class="hero-label">{t('modelDownload')}</span>
          </button>
          {#if canChooseFolder}
            <button
              class="link-button gate-link centered"
              type="button"
              data-sakutto="popup-model-folder"
              onclick={openModelFolderSettings}
            >
              {t('modelFolderChoose')}
            </button>
          {/if}
        {:else}
          <p class="gate-status">{engineText}</p>
          {#if engine?.model.state === 'downloading'}
            <div
              class="track"
              role="progressbar"
              aria-valuemin="0"
              aria-valuemax="100"
              aria-valuenow={downloadPercent}
              aria-label={t('downloadProgressLabel')}
            >
              <span style="width: {downloadPercent}%"></span>
            </div>
          {/if}
          {#if engine?.model.state === 'error'}
            <button class="link-button gate-link" type="button" onclick={openOnboarding}>
              {t('openOnboarding')}
            </button>
          {/if}
        {/if}
      </div>
    {:else}
      <div class="body" class:unsettled={!layoutSettled} inert={!layoutSettled}>
        <!-- This page and this site: the one thing to do now, then how it reads here. -->
        <section class="card">
          {#if pdfUrl.length > 0}
            <button
              class="button hero"
              type="button"
              aria-busy={pdfBusy ? 'true' : 'false'}
              disabled={pdfBusy}
              onclick={openPdf}
            >
              <span class="hero-label">{t('openPdf')}</span>
            </button>
          {:else if pageReady || !pageKnown}
            <button
              class="button hero"
              class:secondary={translated}
              class:busy={progress !== null}
              class:waiting={!pageReady || !canStart}
              type="button"
              aria-keyshortcuts={toggleKeys}
              aria-busy={!paused && view?.pending ? 'true' : 'false'}
              disabled={!pageReady || commandBusy || !canStart}
              onclick={translatePage}
            >
              {#if progress}
                <span
                  class="hero-fill"
                  style="width: {Math.round((progress.done / progress.total) * 100)}%"
                ></span>
              {/if}
              <span class="hero-label">{primaryLabel}</span>
              {#if progress}
                <span class="hero-aux count" aria-hidden="true">
                  {progress.done} / {progress.total}
                </span>
              {:else if translateKey}
                <span class="hero-aux" aria-hidden="true"><kbd>{translateKey}</kbd></span>
              {/if}
            </button>
            {#if showPauseResume}
              <button
                class="button secondary wrap"
                type="button"
                disabled={!pageReady || commandBusy}
                onclick={() => void runPageCommand(paused ? 'resume' : 'pause')}
              >
                {t(paused ? 'pageResumeTranslation' : 'pagePauseTranslation')}
              </button>
            {/if}
            <button
              class="button secondary wrap"
              type="button"
              data-sakutto="popup-translate-region"
              disabled={!pageReady || commandBusy || !canStart}
              onclick={() => void translateRegion()}
            >
              {t('popupTranslateRegion')}
            </button>
            <span class="spoken" aria-live="polite">{progressSpoken}</span>
            {#if pageRateText}<p class="page-rate" data-sakutto="page-rate">{pageRateText}</p>{/if}
          {:else}
            <p class="page-note" role="status">
              {pageMessage === 'unread' ? t('errorPage') : t('pageStatusUnavailable')}
            </p>
            <button class="button hero wrap" type="button" onclick={openTyped}>
              <span class="hero-label">{t('openTyped')}{@render externalIcon()}</span>
            </button>
          {/if}
          {#if pdfFailed}
            <p class="error" role="alert">
              {t(pdfFailReason === 'file-denied' ? 'pdfFileAccessDenied' : 'pdfOpenFailed')}
            </p>
          {/if}

          {#if hasNotes}
            <div class="notes">
              {#if engine?.modelFallback}
                <p role="status">{t('modelSelectionFallback')}</p>
              {/if}
              {#if engine?.engineSource === 'local-server'}
                <p>{t('localServerExperimental')}</p>
              {/if}
              {#if view?.targetAdjusted}
                <p>{t('targetAdjustedNote')}</p>
              {/if}
              {#if view?.sameLanguage}
                <p>{t('sameLanguageHint')}</p>
              {/if}
              {#if xBodyMode}
                <p data-sakutto="x-body-hint">{t('xBodyScopeHint')}</p>
                {#if view?.stopped}
                  <p role="status" data-sakutto="x-body-stopped">{t('xBodyPausedHint')}</p>
                {/if}
              {/if}
            </div>
          {/if}

          {#if (pageReady && host) || !pageKnown}
            {#if needsMailAccess}
              <div class="mail-access" data-sakutto="mail-permission">
                <button
                  class="button secondary small"
                  type="button"
                  disabled={mailPermissionBusy}
                  data-sakutto="mail-permission-enable"
                  onclick={enableMailTranslation}
                >
                  {t('mailBannerEnableForSite')}
                </button>
                {#if mailPermissionError}
                  <p class="error" role="alert" data-sakutto="mail-permission-denied">
                    {t('mailBannerPermissionDenied')}
                  </p>
                {/if}
              </div>
            {/if}
            {#if pdfUrl.length === 0}
              <div class="segmented" role="radiogroup" aria-label={t('displayLabel')}>
                <span class="thumb"></span>
                {#each DISPLAY_OPTIONS as option (option)}
                  <label>
                    <input
                      type="radio"
                      name="sakutto-display"
                      value={option}
                      checked={display === option}
                      onchange={() => void rememberSite({ display: option })}
                    />
                    {@render displayGlyph(option)}
                    <span>
                      {option === 'bilingual' ? t('displayBilingual') : t('displayReplace')}
                    </span>
                  </label>
                {/each}
              </div>
            {/if}
            <label class="switch-row">
              <span class="row-text">
                {t('popupAlwaysTranslate')}
                <small class="host">{host}</small>
              </span>
              <input
                class="switch"
                type="checkbox"
                role="switch"
                checked={rule?.auto === 'always'}
                onchange={setAlways}
              />
            </label>
            {#if permissionError}
              <p class="error" role="alert">{t('errorPermission')}</p>
            {/if}
          {/if}
        </section>

        <!-- Every site, and the ways out of this popup. -->
        <div class="quiet">
          {#if shownSettings}
            <LanguageField
              value={targetLanguage}
              {uiLanguage}
              chip
              onChange={(language: TargetLanguage) => void changeTarget(language)}
            />
            <label class="switch-row">
              <span>{t('showOriginalOnHoverLabel')}</span>
              <input
                class="switch"
                type="checkbox"
                role="switch"
                data-sakutto="show-original-on-hover"
                checked={shownSettings.showOriginalOnHover}
                onchange={setShowOriginalOnHover}
              />
            </label>
            <label class="switch-row">
              <span>{t('videoCaptionsSetting')}</span>
              <input
                class="switch"
                type="checkbox"
                role="switch"
                data-sakutto="video-captions"
                checked={shownSettings.translateVideoCaptions}
                onchange={setVideoCaptions}
              />
            </label>
            {#if captionPermissionError}
              <p class="error" role="alert" data-sakutto="video-captions-denied">
                {t('videoCaptionsPermissionDenied')}
              </p>
            {/if}
          {/if}
          {#if pageReady || !pageKnown}
            <button class="nav-row" type="button" onclick={openTyped}>
              <span>{t('openTyped')}</span>{@render externalIcon()}
            </button>
          {/if}
          {#if showShortcuts}
            <button
              class="nav-row"
              type="button"
              bind:this={keysRow}
              onclick={() => void openKeys()}
            >
              <span>{t('shortcutHeading')}</span>
              <svg
                class="ext-icon"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                stroke-linecap="round"
                stroke-linejoin="round"
                aria-hidden="true"
              >
                <path d="m9 6 6 6-6 6" />
              </svg>
            </button>
          {/if}
        </div>

        {#if settingsError}
          <p class="error" role="alert">
            {settingsError === 'save' ? t('errorSaveSettings') : t('errorSettings')}
          </p>
        {/if}

        <!-- One suggestion at a time, and none while something above needs reading. -->
        {#if offer && !hasAlert}
          <section class="banner">
            <p>{t('highQualityOffer')}</p>
            <div class="banner-actions">
              <button class="button small" type="button" onclick={useHighQuality}>
                {t('useHighQuality')}
              </button>
              <button class="button secondary small" type="button" onclick={dismissHighQuality}>
                {t('dismissHighQuality')}
              </button>
            </div>
          </section>
        {/if}

        <!-- One access request at a time: the mail button above asks for this page first. -->
        {#if showAllSitesHint && !offer && !hasAlert && !needsMailAccess}
          <section class="banner" data-sakutto="all-sites-hint">
            <p>
              {t('allSitesPopupHint')}<button
                class="help-icon"
                type="button"
                aria-label={t('popupAllSitesHelp')}
                title={t('popupAllSitesHelp')}
                onclick={openAllSitesSettings}
              >
                <svg
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  aria-hidden="true"
                >
                  <circle cx="12" cy="12" r="10" />
                  <path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3" />
                  <path d="M12 17h.01" />
                </svg>
              </button>
            </p>
            <div class="banner-actions">
              <button
                class="button secondary small"
                type="button"
                data-sakutto="all-sites-enable"
                onclick={() => void enableAllSites()}
              >
                {t('allSitesPopupEnable')}
              </button>
            </div>
          </section>
        {/if}
      </div>
    {/if}
  {/if}
</main>

<style>
  /* 340px wide; every state stays within the 600px height Chrome allows a popup. */
  .popup {
    display: grid;
    gap: 10px;
    width: 340px;
    padding: var(--space-4);
  }

  .popup.stopped {
    gap: var(--space-2);
    padding: var(--space-3);
  }

  .popup > :global(*),
  .card > :global(*) {
    min-width: 0;
  }

  /* Takes no box of its own, so its children stay items of the popup grid. */
  .body {
    display: contents;
  }

  .unsettled {
    visibility: hidden;
  }

  .brand {
    display: flex;
    align-items: center;
    gap: var(--space-3);
  }

  .brand img {
    flex: none;
    border-radius: var(--radius-sm);
  }

  .identity {
    display: grid;
    flex: 1;
    min-width: 0;
  }

  h1 {
    font-size: 14px;
    font-weight: 700;
    line-height: 1.4;
  }

  .status {
    color: var(--muted);
    font-size: 11.5px;
    line-height: 1.5;
    white-space: pre-line;
  }

  .dot {
    display: inline-block;
    width: 7px;
    height: 7px;
    margin-right: 6px;
    border-radius: 50%;
    background: var(--ok);
    vertical-align: 1px;
  }

  .dot.warn {
    background: var(--warn);
  }

  .icon-button {
    display: inline-grid;
    flex: none;
    place-items: center;
    width: 32px;
    height: 32px;
    margin-right: -6px;
    padding: 0;
    border: 0;
    border-radius: var(--radius-sm);
    background: none;
    color: var(--muted);
  }

  .icon-button.back {
    margin: 0 0 0 -8px;
  }

  .icon-button:hover {
    background: var(--surface-muted);
    color: var(--text);
  }

  .icon-button svg {
    width: 20px;
    height: 20px;
  }

  .ext-icon {
    flex: none;
    width: 16px;
    height: 16px;
  }

  /* This page and this site sit on the one raised surface; the rest stays flat. */
  .card {
    display: grid;
    gap: 10px;
    padding: var(--space-3);
    border: 1px solid var(--hairline);
    border-radius: var(--radius-md);
    background: var(--surface);
    box-shadow: 0 1px 2px rgb(16 24 40 / 0.06);
  }

  .gate-status {
    white-space: pre-line;
  }

  .gate-link {
    justify-self: start;
    padding-inline: 0;
    font-size: 12px;
  }

  .gate-link.centered {
    justify-self: center;
  }

  .track {
    height: 6px;
    overflow: hidden;
    border-radius: 999px;
    background: var(--surface-muted);
  }

  .track > span {
    display: block;
    height: 100%;
    border-radius: 999px;
    background: var(--accent);
    transition: width 0.25s linear;
  }

  /*
   * The one action of the moment. One line and always 44px: when the label and the key do
   * not both fit, the key wraps to a second line that the fixed height hides, so no
   * language makes the button taller between states.
   */
  .hero {
    position: relative;
    display: flex;
    flex-wrap: wrap;
    align-content: flex-start;
    justify-content: center;
    gap: 14px 10px;
    overflow: hidden;
    width: 100%;
    height: 44px;
    padding: 6px 12px;
    font-size: 14px;
    transition:
      transform 0.12s ease,
      background-color 0.18s ease,
      color 0.18s ease,
      border-color 0.18s ease;
  }

  .hero:active {
    transform: scale(0.98);
  }

  /* A command in flight disables the button for a moment; only a real wait dims it. */
  .hero:disabled {
    opacity: 1;
    transform: none;
  }

  .hero.waiting,
  .hero.wrap:disabled {
    opacity: 0.55;
  }

  .hero-label,
  .hero-aux {
    position: relative;
    display: inline-flex;
    align-items: center;
    max-width: 100%;
    height: 30px;
    white-space: nowrap;
  }

  .hero-label .ext-icon {
    margin-left: 6px;
  }

  .hero-aux {
    font-size: 12px;
    font-variant-numeric: tabular-nums;
  }

  .hero-aux kbd {
    border-color: color-mix(in srgb, currentColor 40%, transparent);
    background: color-mix(in srgb, currentColor 12%, transparent);
    color: inherit;
  }

  /* A cold engine stays at zero for seconds; the sliver shows the press was taken. */
  .hero-fill {
    position: absolute;
    inset: 0 auto 0 0;
    min-width: 6%;
    background: color-mix(in srgb, var(--accent) 18%, transparent);
    transition: width 0.3s linear;
  }

  .hero.busy {
    justify-content: space-between;
  }

  /* A screen with little else on it lets a long label take a second line. */
  .hero.wrap {
    height: auto;
    min-height: 44px;
  }

  .hero.wrap .hero-label {
    height: auto;
    min-height: 30px;
    white-space: normal;
  }

  .spoken {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
  }

  .button.small {
    min-height: 32px;
    padding: 4px 12px;
    font-size: 12px;
  }

  .page-note {
    color: var(--muted);
  }

  .page-rate {
    color: var(--muted);
    font-size: 11.5px;
    line-height: 1.35;
    font-variant-numeric: tabular-nums;
  }

  .notes {
    display: grid;
    gap: var(--space-1);
    color: var(--muted);
    font-size: 12px;
    line-height: 1.5;
  }

  .mail-access {
    display: grid;
    gap: var(--space-1);
    justify-items: start;
  }

  /* A quiet two-way switch, so the button above stays the only block of colour. */
  .segmented {
    position: relative;
    display: grid;
    grid-template-columns: 1fr 1fr;
    padding: 3px;
    border-radius: 9px;
    background: var(--surface-muted);
  }

  .thumb {
    position: absolute;
    top: 3px;
    bottom: 3px;
    left: 3px;
    width: calc(50% - 3px);
    border-radius: 6px;
    background: var(--surface);
    box-shadow:
      0 0 0 1px var(--hairline),
      0 1px 2px rgb(16 24 40 / 0.14);
    transition: transform 0.26s cubic-bezier(0.3, 1.25, 0.5, 1);
  }

  @media (prefers-color-scheme: dark) {
    .thumb {
      background: color-mix(in srgb, var(--text) 16%, var(--surface-muted));
      box-shadow: 0 0 0 1px color-mix(in srgb, var(--text) 24%, var(--surface-muted));
    }
  }

  .segmented:has(label:last-of-type input:checked) .thumb {
    transform: translateX(100%);
  }

  .segmented label {
    position: relative;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 7px;
    min-height: 32px;
    padding: 4px 6px;
    border-radius: 6px;
    color: var(--muted);
    line-height: 1.25;
    cursor: pointer;
  }

  .segmented input {
    position: absolute;
    inset: 0;
    margin: 0;
    opacity: 0;
    cursor: pointer;
  }

  .segmented label:has(input:checked) {
    color: var(--text);
    font-weight: 600;
  }

  .segmented label:has(input:focus-visible) {
    outline: 2px solid var(--accent);
    outline-offset: -2px;
  }

  .glyph {
    flex: none;
    width: 18px;
    height: 14px;
  }

  .glyph .source {
    fill: var(--muted);
    opacity: 0.45;
  }

  .glyph .translated {
    fill: var(--accent);
  }

  .switch-row {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    align-items: center;
    gap: var(--space-3);
    min-height: 32px;
    cursor: pointer;
  }

  .host {
    display: block;
    color: var(--muted);
    font-size: 11.5px;
    line-height: 1.4;
    overflow-wrap: anywhere;
  }

  .switch {
    position: relative;
    flex: none;
    width: 40px;
    height: 24px;
    margin: 0;
    border-radius: 999px;
    background: var(--track-off);
    cursor: pointer;
    appearance: none;
    transition: background 0.15s;
  }

  .switch::after {
    position: absolute;
    top: 3px;
    left: 3px;
    width: 18px;
    height: 18px;
    border-radius: 50%;
    background: #ffffff;
    box-shadow: 0 1px 2px rgb(0 0 0 / 0.3);
    content: '';
    transition: transform 0.15s;
  }

  .switch:checked {
    background: var(--accent);
  }

  .switch:checked::after {
    background: var(--accent-contrast);
    transform: translateX(16px);
  }

  /* Lines up with the card's content, so the two read as one column. */
  .quiet {
    display: grid;
    padding: 0 var(--space-3);
  }

  .nav-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-3);
    min-height: 30px;
    margin: 0 -8px;
    padding: 2px 8px;
    border: 0;
    border-radius: var(--radius-sm);
    background: none;
    text-align: left;
  }

  .nav-row:hover {
    background: var(--surface-muted);
  }

  .nav-row .ext-icon {
    color: var(--muted);
  }

  /* Suggestions read apart from the settings: no border, a faint fill. */
  .banner {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px var(--space-3);
    padding: 8px 10px 8px 12px;
    border-radius: var(--radius-md);
    background: var(--surface-muted);
  }

  .banner p {
    flex: 1 1 150px;
    min-width: 0;
    font-size: 12px;
  }

  .banner-actions {
    display: flex;
    gap: var(--space-2);
    margin-left: auto;
  }

  .help-icon {
    display: inline-grid;
    place-items: center;
    width: 24px;
    height: 24px;
    margin: -4px 0 -4px 2px;
    padding: 0;
    border: 0;
    border-radius: 50%;
    background: none;
    color: var(--muted);
    vertical-align: middle;
  }

  .help-icon:hover {
    background: var(--surface);
    color: var(--accent-strong);
  }

  .help-icon svg {
    width: 16px;
    height: 16px;
  }

  /* The shortcut list takes the popup over instead of lengthening it. */
  .keys {
    display: grid;
    gap: 10px;
    animation: slide-in 0.18s ease-out;
  }

  @keyframes slide-in {
    from {
      opacity: 0;
      transform: translateX(10px);
    }
  }

  .keys-head {
    display: flex;
    align-items: center;
    gap: var(--space-1);
  }

  .keys-title {
    font-size: 13px;
    font-weight: 700;
  }

  .shortcut-list {
    display: grid;
    grid-template-columns: max-content 1fr;
    align-items: baseline;
    gap: 6px var(--space-2);
    font-size: 12px;
  }

  .shortcut-list li {
    display: contents;
  }

  kbd,
  .key-missing {
    justify-self: start;
    padding: 0 6px;
    border: 1px solid var(--border);
    border-radius: 5px;
    font-size: 11px;
    line-height: 1.6;
    white-space: nowrap;
  }

  kbd {
    border-bottom-width: 2px;
    background: var(--surface);
    font-family: var(--font-mono);
  }

  .key-missing {
    border-style: dashed;
    color: var(--muted);
  }

  .shortcut-change {
    justify-self: end;
    padding-inline: 0;
    font-size: 12px;
  }

  .shortcut-error {
    justify-self: end;
  }

  @media (prefers-reduced-motion: reduce) {
    .switch,
    .switch::after,
    .thumb,
    .hero,
    .hero-fill,
    .track > span,
    .keys {
      transition: none;
      animation: none;
    }
  }
</style>
