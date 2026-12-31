import { browser } from 'wxt/browser';
import { armFolderCommand } from '@/content/folder-arm-gate';
import { ComposeController, type ComposeLabels, type ComposePreferences } from '@/dom/compose';
import { shouldHandleComposeCommand } from '@/dom/compose-field';
import { detectDocumentLanguage } from '@/dom/detect';
import { fakeOcrRecognize, fakeTranslate } from '@/dom/fake-engine';
import { ImageTranslationController } from '@/dom/image-translation';
import { selectRegion, type RegionSelection } from '@/dom/region-select';
import { isImageRegionStartRequest, isImageTranslateRequest } from '@/shared/image';
import { GmailBannerController, isGmailHost, type GmailBannerLabels } from '@/dom/gmail-banner';
import {
  OutlookBannerController,
  isOutlookHost,
  type OutlookBannerLabels,
} from '@/dom/outlook-banner';
import type { OverlayLabels } from '@/dom/overlay';
import {
  PageSession,
  capturePageSelection,
  preferencesFor,
  type PageSelectionSnapshot,
} from '@/dom/session';
import { XBodyController } from '@/dom/x-body/controller';
import { isXBodyPageUrl, xBodySupported } from '@/dom/x-body/sites';
import { VideoCaptionSession, type CaptionSessionPreferences } from '@/captions/session';
import type { CaptionOverlayLabels } from '@/captions/overlay';
import { captionsAllowedOnPage, videoCaptionPositionSite } from '@/captions/sites';
import {
  loadSiteRule,
  pageHost,
  patchSiteRule,
  saveSiteRule,
  subscribeSiteRules,
  type SiteRule,
} from '@/dom/sites';
import {
  isFolderGrantCompleteMessage,
  isFolderGrantNeededMessage,
} from '@/shared/folder-grant-messages';
import { FOLDER_PERMISSION_ERROR } from '@/engine/model/folder-permission';
import { hasLicenseConsent } from '@/shared/agreement';
import { sharedFolderNeedsUserAction, type ModelStatus } from '@/shared/engine-status';
import { mergeGlossary } from '@sakutto/core/shared/glossary';
import { readRuntimeLastError } from '@/shared/runtime-last-error';
import { currentUiLanguage, t } from '@/shared/i18n';
import {
  displayLanguage,
  effectivePageTarget,
  isTargetLanguage,
  type TargetLanguage,
} from '@/shared/languages';
import { displayTargetLanguage } from '@/ui/language-label';
import {
  boundShortcut,
  defaultShortcutEnabled,
  displayShortcut,
  emptyShortcutAssigned,
  inPageFallbackShortcut,
  isMacPlatform,
  matchesShortcut,
  type ShortcutAssigned,
  type ShortcutCommand,
  type ShortcutEnabled,
} from '@/shared/shortcuts';
import {
  isModelProgressMessage,
  isOcrProgressMessage,
  isPageCommandRequest,
  isPageInfoRequest,
  isPageStateRequest,
  isShortcutQueryResult,
  requestEngineStatus,
  requestEngineWarm,
  type PageCommandName,
  type PageInfo,
  type PageViewState,
  type ShortcutQueryResult,
  type ShortcutSnapshot,
} from '@/shared/messages';
import { modelRemovalOutcome, modelRemovalStopsTranslation } from '@/shared/model-progress';
import { loadSettings, saveSettings, subscribeSettings } from '@/shared/storage';
import type { Settings, VideoCaptionPosition } from '@/shared/settings';
import { typedReadiness, type TypedReadiness } from '@/shared/typed-translation';
import { translateViaBackground } from '@/shared/translation-client';
import { installContentPortLifecycle } from '@/shared/content-port-lifecycle';
import {
  claimContentExtensionInstance,
  contentExtensionId,
  contentScriptInstanceToken,
  installContentInvalidationCleanup,
  isExtensionContextInvalidated,
  purgeForeignMailBannerHosts,
  purgeForeignPageArtifacts,
  registerLiveContentInstanceToken,
  releaseContentExtensionInstance,
  removeOwnedMailBannerHosts,
  unregisterLiveContentInstanceToken,
} from '@/shared/content-instance';

interface ContentBridgeGlobal {
  __sakuttoContentBridgeReady?: boolean;
}

const bridge = globalThis as typeof globalThis & ContentBridgeGlobal;
let imageTranslation: ImageTranslationController | null = null;
let regionSelection: RegionSelection | null = null;

/**
 * Browser bindings plus the broad-grant state. A page may listen only for an empty binding
 * the browser never assigned, and only while the all-sites grant covers it; an assigned key
 * belongs exclusively to `commands.onCommand` in the background.
 */
async function readShortcutState(): Promise<ShortcutQueryResult | null> {
  const response: unknown = await browser.runtime
    .sendMessage({ type: 'commands:shortcuts' })
    .catch(() => {
      readRuntimeLastError();
      return undefined;
    });
  return isShortcutQueryResult(response) ? response : null;
}

function shortcutFor(
  snapshot: ShortcutSnapshot | null,
  enabled: ShortcutEnabled,
  command: ShortcutCommand,
): string {
  return boundShortcut(snapshot, command, {
    enabled: enabled[command],
    mac: isMacPlatform(),
  });
}

function listensFor(
  snapshot: ShortcutSnapshot | null,
  assigned: ShortcutAssigned,
  enabled: ShortcutEnabled,
  command: ShortcutCommand,
): (event: KeyboardEvent) => boolean {
  return (event) => {
    const shortcut = inPageFallbackShortcut(snapshot, command, {
      enabled: enabled[command],
      assigned: assigned[command],
      mac: isMacPlatform(),
    });
    return shortcut.length > 0 && matchesShortcut(event, shortcut);
  };
}

function composePreferencesFor(
  settings: Settings,
  rule: SiteRule,
  readiness: TypedReadiness,
  replaceShortcut: string,
): ComposePreferences {
  const composeTarget = settings.composeTargetLanguage;
  return {
    targetLanguage: composeTarget ?? rule.targetLanguage ?? settings.targetLanguage,
    form: settings.form,
    glossary: mergeGlossary(settings.glossary, rule.glossary),
    enabled: rule.auto !== 'never',
    uiLanguage: currentUiLanguage(),
    showIcon: settings.composeIcon,
    readiness,
    explicitTarget: composeTarget !== null,
    instantReplace: settings.composeInstantReplace,
    popupSize: settings.translationPopupSize,
    plainTextLineBreaks: settings.plainTextLineBreaks,
    replaceShortcut,
    placement: settings.composePlacement,
    sitePlacement: rule.composePlacement ?? null,
    freePoint: rule.composeFreePoint ?? null,
  };
}

async function requestSiteAccess(host: string): Promise<boolean> {
  const response = await browser.runtime.sendMessage({ type: 'site:grant', host }).catch(() => {
    readRuntimeLastError();
    return false;
  });
  return response === true;
}

function composeLabels(readiness?: TypedReadiness): ComposeLabels {
  const setup =
    readiness === 'no-consent'
      ? t('typedNeedsConsent')
      : readiness === 'model-error'
        ? t('typedModelError')
        : t('composeNeedSetup');
  return {
    title: t('composeTitle'),
    icon: t('composeIcon'),
    replace: t('composeReplace'),
    undo: t('composeUndo'),
    close: t('close'),
    pending: t('composePending'),
    failed: t('composeFailed'),
    empty: t('composeEmpty'),
    tooLong: t('composeTooLong'),
    swap: t('composeSwap'),
    replaced: t('composeReplaced'),
    stale: t('composeStale'),
    setup,
    loading: t('composeLoading'),
    ineligible: t('composeIneligible'),
    openSetup: t('composeOpenSetup'),
    target: t('composeTargetLabel'),
    autoSource: t('composeAutoSource'),
    replaceHint: (compose, enter) => t('composeReplaceHint', [compose, enter]),
    langPair: (source, target) => t('composeLangPair', [source, target]),
    into: (language) => t('composeInto', [language]),
    chromeOnly: (language) => t('composeChromeOnly', [language]),
    placementMenu: t('composePlacementMenu'),
    placementSite: t('composePlacementSite'),
    placementFollowSettings: t('composePlacementFollowSettings'),
    placementReset: t('composePlacementReset'),
    placementHandle: t('composePlacementHandle'),
    placementLabel: (placement) =>
      t(
        placement === 'below'
          ? 'composePlacementBelow'
          : placement === 'corner'
            ? 'composePlacementCorner'
            : placement === 'free'
              ? 'composePlacementFree'
              : 'composePlacementAbove',
      ),
  };
}

function composeReadiness(
  settings: Settings,
  model: Pick<ModelStatus, 'state'> | null,
  ready: boolean,
  statusKnown: boolean,
) {
  if (__SAKUTTO_FAKE_ENGINE__ && settings.engineSource !== 'local-server') return 'ready' as const;
  if (!hasLicenseConsent(settings)) {
    return typedReadiness({
      consent: false,
      modelState: model?.state ?? 'absent',
      plamoReady: ready,
      engineSource: settings.engineSource,
    });
  }
  // A failed status fetch is not "no model"; keep showing loading until we know.
  if (!statusKnown && settings.engineSource !== 'local-server') return 'model-busy' as const;
  return typedReadiness({
    consent: true,
    modelState: model?.state ?? 'absent',
    plamoReady: ready,
    engineSource: settings.engineSource,
  });
}

function captionLabels(): CaptionOverlayLabels {
  return {
    label: t('videoCaptionsLabel'),
    pending: t('videoCaptionsPending'),
    showOriginal: t('videoCaptionsShowOriginal'),
    hideOriginal: t('videoCaptionsHideOriginal'),
  };
}

function mailBannerLabels(): GmailBannerLabels | OutlookBannerLabels {
  const uiLanguage = currentUiLanguage();
  const sourceName = (language: string) => displayLanguage(language, uiLanguage);
  return {
    region: t('gmailBannerRegion'),
    detected: (language) => t('gmailBannerDetected', [sourceName(language)]),
    translate: (language) =>
      t('gmailBannerTranslate', [displayTargetLanguage(language, uiLanguage)]),
    showOriginal: t('gmailBannerShowOriginal'),
    showTranslation: t('gmailBannerShowTranslation'),
    translating: t('gmailBannerTranslating'),
    error: t('gmailBannerFailed'),
    close: t('close'),
    translated: (source, target) =>
      t('gmailBannerTranslated', [sourceName(source), displayTargetLanguage(target, uiLanguage)]),
    menu: t('gmailBannerMenu'),
    translateNow: (language) => t('gmailBannerTranslateNow', [sourceName(language)]),
    alwaysTranslate: (language) => t('gmailBannerAlwaysTranslate', [sourceName(language)]),
    neverTranslate: (language) => t('gmailBannerNeverTranslate', [sourceName(language)]),
  };
}

function captionPreferencesFor(
  settings: Settings,
  rule: SiteRule,
  host: string,
): CaptionSessionPreferences {
  const glossary = mergeGlossary(settings.glossary, rule.glossary);
  const site = videoCaptionPositionSite(host);
  return {
    enabled:
      settings.translateVideoCaptions &&
      rule.auto !== 'never' &&
      captionsAllowedOnPage(host, settings.captionCustomHosts, document),
    targetLanguage: effectivePageTarget(settings.targetLanguage, rule.targetLanguage),
    form: settings.form,
    display: settings.videoCaptionDisplay,
    size: settings.videoCaptionSize,
    originalToggle: settings.videoCaptionOriginalToggle,
    position: settings.videoCaptionPositions[site] ?? null,
    glossary: glossary.length > 0 ? glossary : undefined,
    customHosts: settings.captionCustomHosts,
    tier: null,
  };
}

function mailBannerPreferencesFor(
  settings: Settings,
  rule: SiteRule,
  host: string,
  provider: 'gmail' | 'outlook',
) {
  const glossary = mergeGlossary(settings.glossary, rule.glossary);
  const onHost = provider === 'gmail' ? isGmailHost(host) : isOutlookHost(host);
  return {
    enabled: settings.gmailTranslateBanner && onHost && rule.auto !== 'always',
    targetLanguage: effectivePageTarget(settings.targetLanguage, rule.targetLanguage),
    form: settings.form,
    autoLanguages: settings.gmailAutoTranslateLangs,
    neverLanguages: settings.gmailNeverTranslateLangs,
    ...(glossary.length > 0 ? { glossary } : {}),
  };
}

function overlayLabels(xBody = false): OverlayLabels {
  const labels = pageOverlayLabels();
  if (!xBody) return labels;
  return {
    ...labels,
    barLabel: t('xBodyProgressLabel'),
    barProgress: (done, total) => t('xBodyProgress', [String(done), String(total)]),
    barPartial: (blocks) => t('xBodyPartial', [String(blocks)]),
  };
}

function pageOverlayLabels(): OverlayLabels {
  return {
    original: t('originalLabel'),
    chromeNote: t('chromeTranslationNote'),
    machine: t('machineTranslationTooltip'),
    selectionPending: t('selectionPending'),
    selectionFailed: t('selectionFailed'),
    selectionTitle: t('selectionTitle'),
    selectionIcon: t('selectionIcon'),
    selectionResize: t('selectionResizeHandle'),
    selectionCopy: t('selectionCopy'),
    selectionCopied: t('selectionCopied'),
    selectionCopyFailed: t('selectionCopyFailed'),
    close: t('close'),
    barHide: t('pageBarHide'),
    barHidden: t('pageBarHidden'),
    bilingualOn: t('displayNowBilingual'),
    replaceOn: t('displayNowReplace'),
    barLabel: t('pageProgressLabel'),
    barProgress: (done, total) => t('pageProgress', [String(done), String(total)]),
    barRate: (tokens, segments) => t('pageRate', [tokens, segments]),
    barDone: t('pageTranslated'),
    barPartial: (blocks) => t('pagePartial', [String(blocks)]),
    modelMissing: t('modelSelectionMissing'),
    barOriginal: t('restoreThisPage'),
    barAlways: t('alwaysTranslateSite'),
    engineFailed: t('localServerFailed'),
    folderPermission: t('modelFolderPermissionPage'),
    folderEnableTitle: t('modelFolderEnableOneClick'),
    barAlwaysOn: t('pageAlwaysOn'),
    barPause: t('pagePauseTranslation'),
    barResume: t('pageResumeTranslation'),
    barPaused: (done, total) => t('pagePausedProgress', [String(done), String(total)]),
  };
}

function openFolderEnableWindow(): void {
  void browser.runtime.sendMessage({ type: 'folder:open-enable' }).catch(() => {
    readRuntimeLastError();
  });
}

export function contentMain(): void {
  if (bridge.__sakuttoContentBridgeReady) return;
  if (pageHost(location.href) === null) return;
  if (contentExtensionId().length === 0) return;
  bridge.__sakuttoContentBridgeReady = true;

  // The generic content bundle and the idle mail bundle share this isolated world. The
  // guard above makes the second one a no-op; only the winner may claim the page and
  // remove hosts left by an older content-script instance.
  const instanceToken = contentScriptInstanceToken();
  registerLiveContentInstanceToken(instanceToken);
  purgeForeignMailBannerHosts(document, instanceToken);
  purgeForeignPageArtifacts(document, instanceToken);
  claimContentExtensionInstance(document, instanceToken);

  const host = pageHost(location.href) ?? '';
  // Browser bindings label compose UI. Translation commands arrive from the background,
  // except for a never-assigned command on a page the broad all-sites grant keeps covered.
  let shortcutSnapshot: ShortcutSnapshot | null = null;
  let shortcutAssigned = emptyShortcutAssigned();
  // The content world cannot call permissions.contains; the background reports this with
  // the bindings. It stays false until that answer, so an assigned key is never doubled.
  let allSitesAccess = false;
  let shortcutsEnabled = defaultShortcutEnabled();
  let lastCommand = '';
  let lastCommandAt = 0;
  let pageSession: PageSession | null = null;
  let compose: ComposeController | null = null;
  let captions: VideoCaptionSession | null = null;
  let gmailBanner: GmailBannerController | null = null;
  let outlookBanner: OutlookBannerController | null = null;
  let unsubscribeSettings: (() => void) | null = null;
  let unsubscribeSiteRules: (() => void) | null = null;
  let onPageShowStoredRefresh: ((event: PageTransitionEvent) => void) | null = null;
  let shortcutRefreshTimer = 0;
  let modelStatusRetryTimer: number | null = null;
  let invalidationToreDown = false;
  // The passive all-sites injection stays quiet on a host the reader turned off. The first
  // explicit popup or command message flips this for the life of the document.
  let explicitActivationSeen = false;
  let selectionOffersSuppressed = false;
  let pendingExistingSelectionOffer = false;
  let onRuntimeMessage: Parameters<typeof browser.runtime.onMessage.addListener>[0] | null = null;
  let stopPortLifecycle: (() => void) | null = null;
  let stopInvalidationCleanup: (() => void) | null = null;
  const checkInvalidated = (): boolean => {
    if (invalidationToreDown) return true;
    if (!isExtensionContextInvalidated()) return false;
    teardownAfterInvalidation();
    return true;
  };
  const teardownAfterInvalidation = (): void => {
    if (invalidationToreDown) return;
    invalidationToreDown = true;
    stopInvalidationCleanup?.();
    stopInvalidationCleanup = null;
    stopPortLifecycle?.();
    stopPortLifecycle = null;
    window.clearTimeout(shortcutRefreshTimer);
    shortcutRefreshTimer = 0;
    if (modelStatusRetryTimer !== null) {
      window.clearTimeout(modelStatusRetryTimer);
      modelStatusRetryTimer = null;
    }
    window.removeEventListener('focus', scheduleShortcutRefresh);
    document.removeEventListener('visibilitychange', scheduleShortcutRefresh);
    window.removeEventListener('pageshow', onPageShowShortcutRefresh);
    if (onPageShowStoredRefresh) {
      window.removeEventListener('pageshow', onPageShowStoredRefresh);
      onPageShowStoredRefresh = null;
    }
    try {
      unsubscribeSettings?.();
    } catch {
      readRuntimeLastError();
    }
    unsubscribeSettings = null;
    try {
      unsubscribeSiteRules?.();
    } catch {
      readRuntimeLastError();
    }
    unsubscribeSiteRules = null;
    if (onRuntimeMessage) {
      try {
        browser.runtime.onMessage.removeListener(onRuntimeMessage);
      } catch {
        readRuntimeLastError();
      }
      onRuntimeMessage = null;
    }
    pageCommandBridge.deliver = null;
    xBody?.dispose();
    pageSession?.dispose();
    pageSession = null;
    compose?.destroy();
    compose = null;
    captions?.stop();
    captions = null;
    gmailBanner?.dispose();
    outlookBanner?.dispose();
    gmailBanner = null;
    outlookBanner = null;
    regionSelection?.cancel();
    regionSelection = null;
    imageTranslation?.close();
    imageTranslation = null;
    unregisterLiveContentInstanceToken(instanceToken);
    removeOwnedMailBannerHosts(document, instanceToken);
    releaseContentExtensionInstance(document, instanceToken);
    bridge.__sakuttoContentBridgeReady = false;
  };
  stopPortLifecycle = installContentPortLifecycle();
  let modelState: ModelStatus['state'] | null = null;
  let activeModelId: ModelStatus['id'] | null = null;
  let modelRemoved = false;
  let folderNeedsUserAction = false;
  let plamoReady = false;
  let modelStatusKnown = false;
  const refreshShortcuts = (): void => {
    if (checkInvalidated()) return;
    void readShortcutState().then((state) => {
      if (checkInvalidated() || !state) return;
      shortcutSnapshot = state.snapshot;
      shortcutAssigned = state.assigned;
      allSitesAccess = state.allSitesAccess === true;
      compose?.setReplaceShortcut(
        displayShortcut(shortcutFor(shortcutSnapshot, shortcutsEnabled, 'translate-compose')),
      );
    });
  };
  const scheduleShortcutRefresh = (): void => {
    if (checkInvalidated()) return;
    window.clearTimeout(shortcutRefreshTimer);
    shortcutRefreshTimer = window.setTimeout(refreshShortcuts, 80);
  };
  const onPageShowShortcutRefresh = (event: PageTransitionEvent): void => {
    if (event.persisted) scheduleShortcutRefresh();
  };
  refreshShortcuts();
  // Keep the compose label current after a visit to the browser's shortcut editor.
  window.addEventListener('focus', scheduleShortcutRefresh);
  document.addEventListener('visibilitychange', scheduleShortcutRefresh);
  window.addEventListener('pageshow', onPageShowShortcutRefresh);

  let engineSource: Settings['engineSource'] = 'in-browser';
  const engine = {
    async *translate(
      segments: Parameters<typeof translateViaBackground>[0],
      options: Parameters<typeof translateViaBackground>[1],
    ) {
      if (checkInvalidated()) return;
      if (__SAKUTTO_FAKE_ENGINE__ && engineSource !== 'local-server') {
        yield* fakeTranslate(segments, options);
        return;
      }
      try {
        yield* translateViaBackground(segments, options);
      } catch (error) {
        if (checkInvalidated()) return;
        throw error;
      }
    },
  };

  /**
   * An explicit popup or command reached this page. On a host whose rule is `never`, the
   * passive all-sites injection has kept the selection button hidden; an explicit gesture
   * keeps today's behavior, so the offers return from here on. The popup and the command
   * paths both message the page right after `ensureContentScript` confirms it answers.
   */
  const markExplicitPageActivation = (): void => {
    if (explicitActivationSeen) return;
    explicitActivationSeen = true;
    void sessionPromise.then((session) => {
      if (!session || invalidationToreDown || !selectionOffersSuppressed) return;
      selectionOffersSuppressed = false;
      session.setSelectionOffersSuppressed(false);
      if (!pendingExistingSelectionOffer) return;
      pendingExistingSelectionOffer = false;
      session.offerExistingSelection();
    });
  };

  const pageCommandBridge: {
    deliver: ((command: PageCommandName, source?: EventTarget | null) => void) | null;
  } = {
    deliver: null,
  };

  // X post translation: only on https://x.com/ in the Chrome build. The controller exists
  // once the session does; `refreshXBody` re-reads the setting, the rule and the model state.
  let xBody: XBodyController | null = null;
  let refreshXBody: () => void = () => undefined;

  const sessionPromise: Promise<PageSession | null> = (async () => {
    let settings: Settings;
    let rule: SiteRule;
    try {
      [settings, rule] = await Promise.all([loadSettings(), loadSiteRule(host)]);
      if (checkInvalidated()) return null;
    } catch {
      checkInvalidated();
      return null;
    }
    let liveSettings = settings;
    let popupWidthWrite = 0;
    let pageBarWrite = 0;
    engineSource = settings.engineSource;
    const readModelStatus = async (): Promise<boolean> => {
      if (checkInvalidated()) return false;
      const status = await requestEngineStatus().catch(() => null);
      if (checkInvalidated() || !status) return false;
      modelState = status.model.state;
      activeModelId = status.model.id;
      folderNeedsUserAction = sharedFolderNeedsUserAction(status);
      plamoReady = status.plamoReady;
      modelStatusKnown = true;
      return true;
    };
    const initialModelStatusTask = !__SAKUTTO_FAKE_ENGINE__ ? readModelStatus() : null;
    if (checkInvalidated()) return null;
    shortcutsEnabled = settings.shortcutsEnabled;
    const session = new PageSession(document, {
      engine,
      labels: overlayLabels(),
      folderGrantUiActive: folderNeedsUserAction,
      onFolderEnable: openFolderEnableWindow,
      preferences: preferencesFor(settings, rule, host),
      onSitePatch: async (patch) => {
        const current = await loadSiteRule(host);
        await saveSiteRule({ ...current, ...patch, host });
      },
      onGrantSite: () => requestSiteAccess(host),
      onPopupWidth: (width) => {
        popupWidthWrite += 1;
        liveSettings = { ...liveSettings, translationPopupWidth: width };
        void saveSettings({ translationPopupWidth: width });
      },
      onBarDismiss: () => {
        pageBarWrite += 1;
        liveSettings = { ...liveSettings, showPageBar: false };
        void saveSettings({ showPageBar: false });
      },
      pageKey: (event) =>
        allSitesAccess &&
        listensFor(shortcutSnapshot, shortcutAssigned, shortcutsEnabled, 'translate-page')(event),
      bilingualKey: (event) =>
        allSitesAccess &&
        listensFor(shortcutSnapshot, shortcutAssigned, shortcutsEnabled, 'toggle-bilingual')(event),
      selectionKey: (event) =>
        allSitesAccess &&
        listensFor(
          shortcutSnapshot,
          shortcutAssigned,
          shortcutsEnabled,
          'translate-selection',
        )(event),
      onPageCommand: (command) => pageCommandBridge.deliver?.(command),
    });
    pageSession = session;
    const readiness = composeReadiness(
      settings,
      modelState ? { state: modelState } : null,
      plamoReady,
      modelStatusKnown,
    );
    compose = new ComposeController(document, {
      engine,
      labels: composeLabels(readiness),
      preferences: composePreferencesFor(
        settings,
        rule,
        readiness,
        displayShortcut(shortcutFor(shortcutSnapshot, shortcutsEnabled, 'translate-compose')),
      ),
      composeKey: (event) =>
        allSitesAccess &&
        listensFor(
          shortcutSnapshot,
          shortcutAssigned,
          shortcutsEnabled,
          'translate-compose',
        )(event),
      onComposeCommand: (source) => pageCommandBridge.deliver?.('compose', source),
      onWarm: () => {
        if (!__SAKUTTO_FAKE_ENGINE__) void requestEngineWarm();
      },
      onSetup: () => {
        void browser.runtime.sendMessage({ type: 'ui:open-setup' }).catch(() => {
          readRuntimeLastError();
        });
      },
      onTarget: (language: TargetLanguage) => {
        if (!isTargetLanguage(language)) return;
        void saveSettings({ composeTargetLanguage: language });
      },
      onPlacement: (placement) => {
        void patchSiteRule(host, (current) => {
          const next = { ...current, host, composePlacement: placement };
          if (placement !== 'free') delete next.composeFreePoint;
          return next;
        });
      },
      onFollowSettings: () => {
        void patchSiteRule(host, (current) => {
          const next = { ...current, host };
          delete next.composePlacement;
          delete next.composeFreePoint;
          return next;
        });
      },
      onFreePoint: (point) => {
        void patchSiteRule(host, (current) => {
          const next = { ...current, host };
          if (point) {
            next.composePlacement = 'free';
            next.composeFreePoint = point;
          } else {
            delete next.composeFreePoint;
          }
          return next;
        });
      },
    });

    let liveRule = rule;
    if (initialModelStatusTask) {
      void initialModelStatusTask.then((ok) => {
        if (!ok || checkInvalidated() || invalidationToreDown) return;
        session.setFolderGrantUiActive(folderNeedsUserAction);
        const nextReadiness = composeReadiness(
          liveSettings,
          modelState ? { state: modelState } : null,
          plamoReady,
          modelStatusKnown,
        );
        compose?.setLabels(composeLabels(nextReadiness));
        compose?.setPreferences(
          composePreferencesFor(
            liveSettings,
            liveRule,
            nextReadiness,
            displayShortcut(shortcutFor(shortcutSnapshot, shortcutsEnabled, 'translate-compose')),
          ),
        );
        refreshXBody();
      });
    }
    // A passive all-sites injection must not surface the selection button on a host the
    // reader turned Sakutto off for. An explicit activation (recorded by the message
    // listener) or a rule change lifts it again; the explicit command paths still run.
    const syncSelectionSuppression = (): void => {
      const suppress = liveRule.auto === 'never' && !explicitActivationSeen;
      if (suppress === selectionOffersSuppressed) return;
      selectionOffersSuppressed = suppress;
      session.setSelectionOffersSuppressed(suppress);
      if (!suppress && pendingExistingSelectionOffer) {
        pendingExistingSelectionOffer = false;
        session.offerExistingSelection();
      }
    };
    syncSelectionSuppression();
    let captionDisplayWrite = 0;
    let captionPositionWrite = 0;
    let mailLanguagesWrite = 0;

    const persistCaptionPosition = (point: VideoCaptionPosition): void => {
      captionPositionWrite += 1;
      const site = videoCaptionPositionSite(host);
      liveSettings = {
        ...liveSettings,
        videoCaptionPositions: { ...liveSettings.videoCaptionPositions, [site]: point },
      };
      captions?.setPreferences(captionPreferencesFor(liveSettings, liveRule, host));
      void saveSettings({ videoCaptionPositions: liveSettings.videoCaptionPositions });
    };

    captions = new VideoCaptionSession(document, {
      engine,
      labels: captionLabels(),
      preferences: captionPreferencesFor(liveSettings, liveRule, host),
      onDisplayToggle: () => {
        captionDisplayWrite += 1;
        const nextDisplay =
          liveSettings.videoCaptionDisplay === 'bilingual' ? 'replace' : 'bilingual';
        liveSettings = { ...liveSettings, videoCaptionDisplay: nextDisplay };
        captions?.setPreferences(captionPreferencesFor(liveSettings, liveRule, host));
        void saveSettings({ videoCaptionDisplay: nextDisplay });
      },
      onPositionChange: persistCaptionPosition,
    });
    if (captionPreferencesFor(liveSettings, liveRule, host).enabled) captions.start();

    const onMailLanguagesChange = (languages: { auto: string[]; never: string[] }): void => {
      mailLanguagesWrite += 1;
      liveSettings = {
        ...liveSettings,
        gmailAutoTranslateLangs: languages.auto,
        gmailNeverTranslateLangs: languages.never,
      };
      void saveSettings({
        gmailAutoTranslateLangs: languages.auto,
        gmailNeverTranslateLangs: languages.never,
      });
    };
    gmailBanner = new GmailBannerController(document, {
      engine,
      labels: mailBannerLabels(),
      preferences: mailBannerPreferencesFor(liveSettings, liveRule, host, 'gmail'),
      onWarm: () => {
        if (!__SAKUTTO_FAKE_ENGINE__) void requestEngineWarm();
      },
      onLanguagesChange: onMailLanguagesChange,
    });
    outlookBanner = new OutlookBannerController(document, {
      engine,
      labels: mailBannerLabels(),
      preferences: mailBannerPreferencesFor(liveSettings, liveRule, host, 'outlook'),
      onWarm: () => {
        if (!__SAKUTTO_FAKE_ENGINE__) void requestEngineWarm();
      },
      onLanguagesChange: onMailLanguagesChange,
    });
    gmailBanner.start();
    outlookBanner.start();

    const warmForPage = (): void => {
      if (__SAKUTTO_FAKE_ENGINE__) return;
      void requestEngineWarm();
      void requestEngineTier(session, false, captions);
    };
    xBody = new XBodyController(document, session, {
      eligible: xBodySupported() && isXBodyPageUrl(location.href),
      onModeChange: (on) => session.setLabels(overlayLabels(on)),
      onStart: warmForPage,
    });
    refreshXBody = () => {
      xBody?.update({
        settingOn: liveSettings.translateXBody,
        auto: liveRule.auto,
        ready:
          composeReadiness(
            liveSettings,
            modelState ? { state: modelState } : null,
            plamoReady,
            modelStatusKnown,
          ) === 'ready',
      });
    };

    const detected = await detectDocumentLanguage(document);
    if (checkInvalidated()) return null;
    session.setDetectedLanguage(detected);

    // A selection made before this script initialized never fired `selectionchange` here.
    // Offer the existing highlight once — on every injection path, never as a page
    // translation — so a highlight made just before init still gets the button.
    if (selectionOffersSuppressed) pendingExistingSelectionOffer = true;
    else session.offerExistingSelection();

    let storedRead = 0;
    const applyStored = async (): Promise<void> => {
      if (checkInvalidated()) return;
      const read = ++storedRead;
      const writeId = captionDisplayWrite;
      const positionWriteId = captionPositionWrite;
      const popupWidthId = popupWidthWrite;
      const pageBarId = pageBarWrite;
      const mailLanguagesId = mailLanguagesWrite;
      let nextSettings: Settings;
      let nextRule: SiteRule;
      try {
        [nextSettings, nextRule] = await Promise.all([loadSettings(), loadSiteRule(host)]);
      } catch {
        checkInvalidated();
        return;
      }
      if (checkInvalidated()) return;
      if (read !== storedRead) return;
      const display =
        writeId === captionDisplayWrite
          ? nextSettings.videoCaptionDisplay
          : liveSettings.videoCaptionDisplay;
      const positions =
        positionWriteId === captionPositionWrite
          ? nextSettings.videoCaptionPositions
          : liveSettings.videoCaptionPositions;
      const popupWidth =
        popupWidthId === popupWidthWrite
          ? nextSettings.translationPopupWidth
          : liveSettings.translationPopupWidth;
      const showPageBar =
        pageBarId === pageBarWrite ? nextSettings.showPageBar : liveSettings.showPageBar;
      const gmailAutoTranslateLangs =
        mailLanguagesId === mailLanguagesWrite
          ? nextSettings.gmailAutoTranslateLangs
          : liveSettings.gmailAutoTranslateLangs;
      const gmailNeverTranslateLangs =
        mailLanguagesId === mailLanguagesWrite
          ? nextSettings.gmailNeverTranslateLangs
          : liveSettings.gmailNeverTranslateLangs;
      liveSettings = {
        ...nextSettings,
        translationPopupWidth: popupWidth,
        showPageBar,
        videoCaptionDisplay: display,
        videoCaptionPositions: positions,
        gmailAutoTranslateLangs,
        gmailNeverTranslateLangs,
      };
      liveRule = nextRule;
      syncSelectionSuppression();
      engineSource = liveSettings.engineSource;
      shortcutsEnabled = liveSettings.shortcutsEnabled;
      session.setLabels(overlayLabels(xBody?.active === true));
      session.setPreferences(preferencesFor(liveSettings, liveRule, host));
      const readiness = composeReadiness(
        liveSettings,
        modelState ? { state: modelState } : null,
        plamoReady,
        modelStatusKnown,
      );
      compose?.setLabels(composeLabels(readiness));
      compose?.setPreferences(
        composePreferencesFor(
          liveSettings,
          liveRule,
          readiness,
          displayShortcut(shortcutFor(shortcutSnapshot, shortcutsEnabled, 'translate-compose')),
        ),
      );
      captions?.setLabels(captionLabels());
      captions?.setPreferences(captionPreferencesFor(liveSettings, liveRule, host));
      gmailBanner?.setLabels(mailBannerLabels());
      gmailBanner?.setPreferences(mailBannerPreferencesFor(liveSettings, liveRule, host, 'gmail'));
      outlookBanner?.setLabels(mailBannerLabels());
      outlookBanner?.setPreferences(
        mailBannerPreferencesFor(liveSettings, liveRule, host, 'outlook'),
      );
      // Turning the setting off or a `never` rule stops X post translation at once and puts
      // Sakutto's translations back; turning it on starts it without a reload.
      refreshXBody();
    };

    unsubscribeSettings = subscribeSettings(() => {
      void applyStored();
      void imageTranslation?.resumeAfterConsent();
    });
    unsubscribeSiteRules = subscribeSiteRules(() => {
      void applyStored();
    });
    onPageShowStoredRefresh = (event: PageTransitionEvent) => {
      if (!event.persisted || checkInvalidated()) return;
      void applyStored();
    };
    window.addEventListener('pageshow', onPageShowStoredRefresh);

    // A status fetch can land while the offscreen host is still opening. Retry a few times
    // instead of leaving compose on "loading" until the next model-progress event; after
    // that, show the setup/error state rather than claiming a load is still running.
    let statusRetries = 0;
    const retryModelStatus = async (): Promise<void> => {
      modelStatusRetryTimer = null;
      if (checkInvalidated() || modelStatusKnown || __SAKUTTO_FAKE_ENGINE__) return;
      if (await readModelStatus()) {
        await applyStored();
        return;
      }
      if (checkInvalidated()) return;
      statusRetries += 1;
      if (statusRetries >= 4) {
        modelStatusKnown = true;
        await applyStored();
        return;
      }
      modelStatusRetryTimer = window.setTimeout(
        () => void retryModelStatus(),
        500 * 2 ** (statusRetries - 1),
      );
    };
    if (!modelStatusKnown && !__SAKUTTO_FAKE_ENGINE__) {
      modelStatusRetryTimer = window.setTimeout(() => void retryModelStatus(), 500);
    }

    // On x.com with X post translation on, the controller starts the scoped run itself once
    // Sakutto can translate; an `always` rule means the same thing there.
    refreshXBody();
    if (rule.auto === 'always' && !xBody.active) {
      warmForPage();
      void session.translate();
    }
    return session;
  })();

  /** Refresh the folder-grant gate after a model/folder transition, not on every chunk. */
  const refreshFolderGrantUi = async (): Promise<void> => {
    if (checkInvalidated()) return;
    const status = await requestEngineStatus().catch(() => null);
    if (checkInvalidated() || !status) return;
    folderNeedsUserAction = sharedFolderNeedsUserAction(status);
    const session = await sessionPromise;
    if (!session || invalidationToreDown) return;
    session.setFolderGrantUiActive(folderNeedsUserAction);
  };

  /** The page state the popup reads, with whether X post translation was stopped here. */
  const pageView = (session: PageSession): PageViewState =>
    xBody?.stopped ? { ...session.state(), stopped: true } : session.state();

  const run = async (
    command: PageCommandName,
    selection?: PageSelectionSnapshot | null,
    source?: EventTarget | null,
  ) => {
    if (checkInvalidated()) return null;
    const now = Date.now();
    // Compose re-entry is owned by the controller so a Chrome command that found no field
    // cannot swallow the page keydown (or a second command) that does.
    if (command !== 'compose' && lastCommand === command && now - lastCommandAt < 80) {
      const current = await sessionPromise;
      return current ? pageView(current) : null;
    }
    lastCommand = command;
    lastCommandAt = now;
    const session = await sessionPromise;
    if (!session || checkInvalidated()) return null;
    const [liveSettings, liveRule] = await Promise.all([loadSettings(), loadSiteRule(host)]);
    if (checkInvalidated()) return null;
    captions?.setPreferences(captionPreferencesFor(liveSettings, liveRule, host));
    // Keyboard assignment is enforced by `commands.onCommand`. This path also serves the
    // popup and context menu.
    if (!__SAKUTTO_FAKE_ENGINE__) {
      void requestEngineWarm();
      void requestEngineTier(session, false, captions);
    }
    if (command === 'compose') {
      if (shouldHandleComposeCommand(document)) compose?.handleShortcut(source);
      return pageView(session);
    }
    const armed = await armFolderCommand(command);
    if (checkInvalidated()) return null;
    if (armed === 'deferred') {
      session.beginFolderGrantWait();
      return pageView(session);
    }
    if (command === 'selection' && selection) {
      // The menu may have collapsed the document selection while the arm round-trip ran.
      session.translateSelection(selection.text, selection.rect, true, selection.range);
      return pageView(session);
    }
    if (xBody?.active && (command === 'toggle' || command === 'restore')) {
      // On x.com the page button stops or resumes X post translation for this tab.
      await xBody.toggle(command);
      return pageView(session);
    }
    if (xBody?.active && command === 'bilingual') xBody.noteStarted();
    await session.handle(command);
    return pageView(session);
  };
  pageCommandBridge.deliver = (command, source) => {
    if (checkInvalidated()) return;
    const selection = command === 'selection' ? capturePageSelection(document) : null;
    void run(command, selection, source);
  };

  const imageController = (): ImageTranslationController =>
    (imageTranslation ??= new ImageTranslationController({
      ...(__SAKUTTO_FAKE_ENGINE__ ? { translate: fakeTranslate, recognize: fakeOcrRecognize } : {}),
      labels: {
        heading: t('imageTranslationHeading'),
        pending: t('imageTranslating'),
        failed: t('imageTranslationFailed'),
        empty: t('imageTranslationEmpty'),
        close: t('imageTranslationClose'),
        original: t('imageOriginalText'),
        permission: t('imageTranslationPermission'),
        captureFailed: t('regionCaptureFailed'),
        copy: t('selectionCopy'),
        copied: t('selectionCopied'),
        copyFailed: t('selectionCopyFailed'),
        resize: t('selectionResizeHandle'),
        ocrMissing: t('ocrDownloadRequired'),
        ocrDownloadFailed: t('ocrDownloadFailed'),
        needsConsent: t('typedNeedsConsent'),
        openSetup: t('composeOpenSetup'),
      },
      onWidthChange: (width) => void saveSettings({ imagePopupWidth: width }),
    }));

  onRuntimeMessage = (message, sender, sendResponse) => {
    if (checkInvalidated() || sender.id !== browser.runtime.id) return;
    if (isImageRegionStartRequest(message)) {
      if (window !== window.top) return;
      // An open result card would otherwise be part of the next screenshot.
      imageTranslation?.close();
      regionSelection?.cancel();
      regionSelection = selectRegion(document, t('regionSelectHint'));
      void regionSelection.result.then((rect) => {
        if (rect) void imageController().startRegion(rect);
      });
      sendResponse(true);
      return;
    }
    if (isImageTranslateRequest(message)) {
      void imageController().start(message.srcUrl);
      sendResponse(true);
      return;
    }
    if (isFolderGrantCompleteMessage(message)) {
      void sessionPromise.then(async (session) => {
        if (!session || invalidationToreDown) return;
        session.endFolderGrantWait();
        await refreshFolderGrantUi();
      });
      return;
    }
    if (isFolderGrantNeededMessage(message)) {
      folderNeedsUserAction = true;
      void sessionPromise.then((session) => {
        if (!session || invalidationToreDown) return;
        session.setFolderGrantUiActive(true);
        session.beginFolderGrantWait();
      });
      return;
    }
    if (isPageInfoRequest(message)) {
      sendResponse({ lang: document.documentElement.lang } satisfies PageInfo);
      return;
    }
    if (isOcrProgressMessage(message)) {
      imageTranslation?.updateOcrDownload(message.status);
      return;
    }
    if (isModelProgressMessage(message)) {
      const status = message.status;
      // `ready` now reaches pages too. Ignore one for a model that is merely installed but
      // not the active translation model; only a delete recovery may adopt a different id.
      if (
        status.state === 'ready' &&
        !modelRemoved &&
        activeModelId !== null &&
        status.id !== activeModelId
      ) {
        return;
      }
      const removedActiveModel =
        status.state === 'absent' && (activeModelId === null || status.id === activeModelId);
      const modelReturned = modelRemoved && (status.state === 'loaded' || status.state === 'ready');

      if (status.state === 'absent') {
        if (removedActiveModel) {
          activeModelId = null;
          modelState = 'absent';
          modelStatusKnown = true;
          plamoReady = false;
          modelRemoved = true;
        }
      } else {
        modelState = status.state;
        modelStatusKnown = true;
        if (status.state === 'loaded' || status.state === 'ready') {
          activeModelId = status.id;
          if (status.state === 'loaded') plamoReady = true;
        }
      }
      if (modelReturned) modelRemoved = false;

      void sessionPromise.then(async (session) => {
        if (!session || checkInvalidated()) return;
        let nextSettings: Settings;
        let nextRule: SiteRule;
        try {
          [nextSettings, nextRule] = await Promise.all([loadSettings(), loadSiteRule(host)]);
        } catch {
          checkInvalidated();
          return;
        }
        if (checkInvalidated()) return;
        const readiness = composeReadiness(nextSettings, message.status, plamoReady, true);
        compose?.setLabels(composeLabels(readiness));
        compose?.setPreferences(
          composePreferencesFor(
            nextSettings,
            nextRule,
            readiness,
            displayShortcut(shortcutFor(shortcutSnapshot, shortcutsEnabled, 'translate-compose')),
          ),
        );
        let missingAfterRemoval = false;
        // A local server never reads the GGUF file, so deleting every in-browser model
        // leaves its pages translating. Only the in-browser engine loses its file here.
        if (
          removedActiveModel &&
          modelRemoved &&
          modelRemovalStopsTranslation(nextSettings.engineSource)
        ) {
          const current = await requestEngineStatus().catch(() => null);
          if (checkInvalidated()) return;
          if (current && modelRemovalOutcome(status, current.model) === 'recovered') {
            activeModelId = current.model.id;
            modelState = current.model.state;
            modelStatusKnown = true;
            plamoReady = current.plamoReady;
            folderNeedsUserAction = sharedFolderNeedsUserAction(current);
            modelRemoved = false;
            session.setFolderGrantUiActive(folderNeedsUserAction);
            session.retryUntranslated();
          } else {
            missingAfterRemoval = true;
          }
        }
        if (missingAfterRemoval) session.noteModelMissing();
        if (modelReturned) session.retryUntranslated();
        // A model that finished loading (or went away) changes whether X post translation
        // may turn off Grok translations and start.
        refreshXBody();
        if (message.status.error === FOLDER_PERMISSION_ERROR) {
          folderNeedsUserAction = true;
          session.setFolderGrantUiActive(true);
          session.noteFolderPermission();
        }
        if (
          (message.status.state === 'loaded' || message.status.state === 'ready') &&
          !__SAKUTTO_FAKE_ENGINE__
        ) {
          void requestEngineTier(session, true, captions);
          if (!removedActiveModel) await refreshFolderGrantUi();
        }
      });
      return;
    }
    if (isPageStateRequest(message)) {
      // Only the popup asks for page state: this is an explicit look at the page.
      markExplicitPageActivation();
      void sessionPromise.then((session) => {
        if (!session || invalidationToreDown) return;
        sendResponse(pageView(session));
      });
      return true;
    }
    if (!isPageCommandRequest(message)) return;
    // A command is the popup, a context menu, or an assigned browser command.
    markExplicitPageActivation();
    // Capture before the first await: opening a context menu can clear the selection while
    // the background arm round-trip is still running.
    const selection = message.command === 'selection' ? capturePageSelection(document) : null;
    void sessionPromise.then(async (session) => {
      if (!session || invalidationToreDown) return;
      sendResponse(await run(message.command, selection));
    });
    return true;
  };
  browser.runtime.onMessage.addListener(onRuntimeMessage);
  stopInvalidationCleanup = installContentInvalidationCleanup(teardownAfterInvalidation, {
    doc: document,
  });
}

async function requestEngineTier(
  session: PageSession,
  retry = false,
  captions: VideoCaptionSession | null = null,
): Promise<void> {
  try {
    const status = await requestEngineStatus();
    if (status?.tier) {
      session.setTier(status.tier);
      captions?.setTier(status.tier);
    }
    if (retry || status?.model.state === 'loaded') session.retryUntranslated();
  } catch {
    // A load broadcast still re-queues the blocks that failed while the model loaded.
    if (retry) session.retryUntranslated();
  }
}
