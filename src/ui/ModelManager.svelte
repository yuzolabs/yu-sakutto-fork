<script lang="ts">
  import { onMount } from 'svelte';
  import { browser } from 'wxt/browser';
  import {
    HIGH_QUALITY_MODEL_ID,
    SELECTABLE_MODEL_IDS,
    getModel,
    type ModelId,
  } from '@sakutto/models/catalog';
  import {
    DEFAULT_OCR_TIER,
    OCR_TIER_CATALOG,
    SELECTABLE_OCR_TIERS,
    type OcrTier,
  } from '@sakutto/models/ocr-catalog';
  import type { AssetStatus } from '@sakutto/models/asset';
  import { FOLDER_PERMISSION_ERROR } from '@/engine/model/folder-permission';
  import {
    canDeleteBrowserCopy,
    folderRecordsModel,
    sharedFolderNeedsPermission,
    sharedFolderStorageActive,
    shouldOfferRecordedFolderModel,
    type SharedFolderStatus,
  } from '@/engine/model/folder-status';
  import { SHARED_FOLDER_CHANGED_EVENT } from '@/engine/model/folder-offer';
  import { isFolderStorageRefreshedMessage } from '@/shared/folder-grant-messages';
  import { isModelIntegrityError } from '@/engine/model/manager';
  import { ensureStoredFolderPermission } from '@/engine/model/shared-folder';
  import { modelCanTranslate, type ModelStatus } from '@/shared/engine-status';
  import { hasLicenseConsent } from '@/shared/agreement';
  import { openOrFocusExtensionTab } from '@/shared/extension-tabs';
  import { integrityMessageKey, t } from '@/shared/i18n';
  import {
    isModelProgressMessage,
    requestEngineStatus,
    requestModelCancel,
    requestModelDelete,
    requestModelFolderDeleteOpfs,
    requestModelDownload,
    requestModelFolderReload,
    requestModelAttach,
    requestModelUse,
    isOcrProgressMessage,
    requestOcrCancel,
    requestOcrDelete,
    requestOcrDownload,
    requestOcrInspect,
  } from '@/shared/messages';
  import { loadSettings, saveSettings } from '@/shared/storage';
  import { formatByteSize } from './format';

  interface Props {
    onMissingChange?: (missing: boolean) => void;
  }

  let { onMissingChange }: Props = $props();

  const models: readonly ModelId[] = SELECTABLE_MODEL_IDS;
  const ocrTiers = SELECTABLE_OCR_TIERS;
  type AssetTarget = { kind: 'plamo'; id: ModelId } | { kind: 'ocr'; id: OcrTier };

  let statuses = $state<Partial<Record<ModelId, ModelStatus>>>({});
  let ocrStatuses = $state<Partial<Record<OcrTier, AssetStatus<OcrTier>>>>({});
  let selectedOcrTier = $state<OcrTier>(DEFAULT_OCR_TIER);
  let activeId = $state<ModelId | null>(null);
  let fallback = $state(false);
  let busy = $state<string | null>(null);
  let folderIntegrity = $state<ReadonlySet<ModelId>>(new Set());
  let folderBlocked = $state(false);
  let sharedFolder = $state<SharedFolderStatus | null>(null);
  let sharedFolderDelete = $derived(sharedFolderStorageActive(sharedFolder));
  let anyRecordedInFolder = $derived(models.some((id) => folderRecordsModel(sharedFolder, id)));
  let anyInstalled = $derived(
    models.some((id) => {
      const state = statuses[id]?.state;
      return state !== undefined && (modelCanTranslate({ state }) || state === 'loading');
    }),
  );
  let missing = $derived(
    !fallback &&
      !folderBlocked &&
      !anyInstalled &&
      !anyRecordedInFolder &&
      Object.keys(statuses).length > 0,
  );

  $effect(() => {
    onMissingChange?.(missing);
  });

  function label(id: ModelId): string {
    return id === HIGH_QUALITY_MODEL_ID ? t('modelHigh') : t('modelStandard');
  }

  function ocrLabel(tier: OcrTier): string {
    return tier === 'high' ? t('ocrTierHigh') : t('ocrTierStandard');
  }

  function apply(status: ModelStatus) {
    if (status.error === FOLDER_PERMISSION_ERROR) folderBlocked = true;
    if (isModelIntegrityError(status.error)) {
      void applyIntegrityStatus(status);
      return;
    }
    statuses = { ...statuses, [status.id]: status };
    if (status.state === 'loaded') void syncActive();
  }

  async function applyIntegrityStatus(status: ModelStatus) {
    const engine = await requestEngineStatus();
    folderIntegrity = new Set(
      engine?.sharedFolder?.integrityIssues.map((issue) => issue.modelId) ?? [],
    );
    folderBlocked = sharedFolderNeedsPermission(engine?.sharedFolder);
    sharedFolder = engine?.sharedFolder ?? null;
    statuses = { ...statuses, [status.id]: status };
    if (engine) activeId = engine.model.id;
  }

  function applyOcr(status: AssetStatus<OcrTier>) {
    ocrStatuses = { ...ocrStatuses, [status.id]: status };
  }

  function ocrErrorText(error: string): string | null {
    if (error === FOLDER_PERMISSION_ERROR) return null;
    return error;
  }

  function markOcrFolderBlocked(tier: OcrTier): void {
    ocrStatuses = {
      ...ocrStatuses,
      [tier]: {
        id: tier,
        state: 'error',
        received: 0,
        total: OCR_TIER_CATALOG[tier].size,
        progress: 0,
        error: FOLDER_PERMISSION_ERROR,
      },
    };
  }

  async function syncActive() {
    const engine = await requestEngineStatus();
    if (engine) activeId = engine.model.id;
  }

  function errorText(id: ModelId, error: string): string | null {
    if (error === FOLDER_PERMISSION_ERROR) return null;
    if (isModelIntegrityError(error)) {
      // Shared-folder failures are shown once under the folder settings.
      if (folderIntegrity.has(id)) return null;
      return t(integrityMessageKey(error), [getModel(id).file]);
    }
    return error;
  }

  async function refresh() {
    const next: Partial<Record<ModelId, ModelStatus>> = { ...statuses };
    for (const id of models) {
      const status = await requestModelAttach(id);
      if (status) next[id] = status;
    }
    const engine = await requestEngineStatus();
    if (engine) {
      activeId = engine.model.id;
      fallback = engine.modelFallback === true;
      sharedFolder = engine.sharedFolder ?? null;
      folderIntegrity = new Set(
        engine.sharedFolder?.integrityIssues.map((issue) => issue.modelId) ?? [],
      );
      folderBlocked = sharedFolderNeedsPermission(engine.sharedFolder);
    }
    statuses = next;
    const ocrNext = { ...ocrStatuses };
    for (const tier of ocrTiers) {
      const status = await requestOcrInspect(tier);
      if (status) ocrNext[tier] = status;
    }
    ocrStatuses = ocrNext;
    const stored = await loadSettings().catch(() => null);
    if (stored) selectedOcrTier = stored.selectedOcrTier;
  }

  /** Returns false when a linked folder still needs a grant; OPFS is not a silent fallback. */
  async function ensureFolderPermissionForAction(): Promise<boolean> {
    const access = await ensureStoredFolderPermission().catch(() => null);
    if (access?.status === 'granted' && access.changed) {
      await requestModelFolderReload();
      await refresh();
    } else if (access && access.status !== 'none') {
      const engine = await requestEngineStatus();
      if (engine) {
        sharedFolder = engine.sharedFolder ?? null;
        folderBlocked = sharedFolderNeedsPermission(engine.sharedFolder);
      }
    }
    return !folderBlocked;
  }

  async function download(target: AssetTarget) {
    const stored = await loadSettings().catch(() => null);
    if (!hasLicenseConsent(stored)) {
      void openOrFocusExtensionTab('/onboarding.html');
      return;
    }
    const key = target.kind === 'ocr' ? `ocr:${target.id}` : target.id;
    busy = key;
    try {
      if (!(await ensureFolderPermissionForAction())) {
        if (target.kind === 'ocr') markOcrFolderBlocked(target.id);
        return;
      }
      if (target.kind === 'plamo') await requestModelDownload(target.id);
      else await requestOcrDownload(target.id);
    } finally {
      busy = null;
    }
  }

  async function selectOcr(tier: OcrTier) {
    if (busy !== null) return;
    selectedOcrTier = tier;
    await saveSettings({ selectedOcrTier: tier }).catch(() => null);
    await download({ kind: 'ocr', id: tier });
  }

  async function useOcr(tier: OcrTier) {
    selectedOcrTier = tier;
    await saveSettings({ selectedOcrTier: tier }).catch(() => null);
  }

  async function use(id: ModelId) {
    busy = id;
    await ensureFolderPermissionForAction();
    const status = await requestModelUse(id);
    if (status) {
      apply(status);
      if (modelCanTranslate(status) || status.state === 'loading') activeId = id;
    }
    busy = null;
  }

  async function remove(target: AssetTarget) {
    const key = target.kind === 'ocr' ? `ocr:${target.id}` : target.id;
    busy = key;
    try {
      if (!(await ensureFolderPermissionForAction())) {
        if (target.kind === 'ocr') markOcrFolderBlocked(target.id);
        return;
      }
      if (target.kind === 'ocr') {
        const status = await requestOcrDelete(target.id);
        if (status) applyOcr(status);
      } else if (sharedFolderStorageActive(sharedFolder)) {
        const folder = await requestModelFolderDeleteOpfs(target.id);
        if (folder) sharedFolder = folder;
      } else {
        const status = await requestModelDelete(target.id);
        if (status) apply(status);
      }
      await refresh();
    } finally {
      busy = null;
    }
  }

  onMount(() => {
    const listener = (message: unknown) => {
      if (isFolderStorageRefreshedMessage(message)) {
        void refresh();
        return;
      }
      if (isOcrProgressMessage(message)) {
        applyOcr(message.status);
        return;
      }
      if (!isModelProgressMessage(message)) return;
      apply(message.status);
    };
    const onFolderChanged = (): void => {
      void refresh();
    };
    const onFocus = (): void => {
      void refresh();
    };
    const onVisibility = (): void => {
      if (document.visibilityState === 'visible') void refresh();
    };
    browser.runtime.onMessage.addListener(listener);
    window.addEventListener(SHARED_FOLDER_CHANGED_EVENT, onFolderChanged);
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisibility);
    void refresh();
    return () => {
      browser.runtime.onMessage.removeListener(listener);
      window.removeEventListener(SHARED_FOLDER_CHANGED_EVENT, onFolderChanged);
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  });
</script>

<section class="model-block" aria-labelledby="translation-models-heading">
  <div class="section-head">
    <h2 class="model-heading" id="translation-models-heading">{t('translationModelsHeading')}</h2>
  </div>
  <div class="group">
    {#if fallback}
      <p class="muted" role="status">{t('modelSelectionFallback')}</p>
    {:else if missing && !onMissingChange}
      <p class="error" role="alert">{t('modelSelectionMissing')}</p>
    {/if}
    {#if sharedFolderDelete}
      <p class="muted delete-note">{t('modelDeleteSharedFolderHint')}</p>
    {/if}

    <ul class="models">
      {#each models as id (id)}
        {@const status = statuses[id]}
        {@const state = status?.state ?? 'absent'}
        {@const downloading = state === 'downloading'}
        {@const verifying = state === 'verifying'}
        {@const offerRecorded =
          shouldOfferRecordedFolderModel(sharedFolder, id, state) && activeId !== id}
        {@const deleteLabel = sharedFolderDelete ? t('modelDeleteSharedFolder') : t('modelDelete')}
        {@const hasBrowserCopy =
          state !== 'absent' || (sharedFolder?.opfsCopies?.includes(id) ?? false)}
        {@const showDelete =
          hasBrowserCopy && (!sharedFolderDelete || canDeleteBrowserCopy(sharedFolder, id))}
        <li>
          <div class="summary">
            <div class="summary-head">
              <strong>{label(id)}</strong>
              {#if activeId === id && (state === 'ready' || state === 'loaded')}
                <span class="badge">{t('modelInUse')}</span>
              {/if}
            </div>
            <span class="setting-desc">{formatByteSize(getModel(id).size)}</span>
          </div>
          {#if status && (downloading || verifying || state === 'partial' || state === 'loading')}
            <p class="muted">
              {formatByteSize(status.received)} / {formatByteSize(status.total)}
            </p>
          {/if}
          {#if status?.error}
            {@const message = errorText(id, status.error)}
            {#if message}
              <p class="error" role="alert">{message}</p>
            {/if}
          {/if}
          <div class="actions">
            {#if downloading || verifying}
              {#if verifying}
                <p class="muted" role="status">{t('modelVerifying')}</p>
              {/if}
              <!-- Verification still reads local bytes and can be cancelled. Keep the same control
               visible instead of replacing it with a status label. -->
              <button
                class="button secondary"
                type="button"
                aria-label={`${label(id)} ${t('downloadCancel')}`}
                onclick={() => requestModelCancel(id)}
              >
                {t('downloadCancel')}
              </button>
            {:else if state === 'ready' || state === 'loaded'}
              {#if activeId !== id}
                <button
                  class="button"
                  type="button"
                  aria-label={`${label(id)} ${t('modelUse')}`}
                  disabled={busy === id}
                  onclick={() => use(id)}
                >
                  {t('modelUse')}
                </button>
              {/if}
            {:else if offerRecorded}
              <button
                class="button"
                type="button"
                aria-label={`${label(id)} ${t('modelUse')}`}
                disabled={busy === id}
                onclick={() => use(id)}
              >
                {t('modelUse')}
              </button>
            {:else if state === 'loading'}
              <!-- The file is here and the runtime is reading it. A Download button in this
               state is a start control for something that is already under way. -->
              <p class="muted">{t('runtimeLoading')}</p>
            {:else if !folderBlocked}
              <button
                class="button secondary"
                type="button"
                aria-label={`${label(id)} ${state === 'partial' ? t('downloadResume') : t('modelDownload')}`}
                disabled={busy === id}
                onclick={() => download({ kind: 'plamo', id })}
              >
                {state === 'partial' ? t('downloadResume') : t('modelDownload')}
              </button>
            {/if}
            {#if showDelete}
              <button
                class="button secondary"
                type="button"
                aria-label={`${label(id)} ${deleteLabel}`}
                disabled={busy === id}
                onclick={() => remove({ kind: 'plamo', id })}
              >
                {deleteLabel}
              </button>
            {/if}
          </div>
        </li>
      {/each}
    </ul>
  </div>
</section>

<section class="model-block" aria-labelledby="ocr-models-heading">
  <div class="section-head">
    <h2 class="model-heading" id="ocr-models-heading">{t('ocrModelsHeading')}</h2>
  </div>
  <div class="group">
    {#if sharedFolderNeedsPermission(sharedFolder)}
      <p class="error" role="alert">{t('modelFolderPermissionNeeded')}</p>
    {/if}
    <ul class="models">
      {#each ocrTiers as tier (tier)}
        {@const status = ocrStatuses[tier]}
        {@const state = status?.state ?? 'absent'}
        {@const downloading = state === 'downloading' || state === 'verifying'}
        <li>
          <div class="summary">
            <div class="summary-head">
              <strong>{ocrLabel(tier)}</strong>
              {#if selectedOcrTier === tier && (state === 'ready' || state === 'loaded')}
                <span class="badge">{t('modelInUse')}</span>
              {/if}
            </div>
            <span class="setting-desc">{formatByteSize(OCR_TIER_CATALOG[tier].size)}</span>
          </div>
          {#if status && (downloading || state === 'partial' || state === 'loading')}
            <p class="muted">{formatByteSize(status.received)} / {formatByteSize(status.total)}</p>
          {/if}
          {#if status?.error}
            {@const message = ocrErrorText(status.error)}
            {#if message}
              <p class="error" role="alert">{message}</p>
            {/if}
          {/if}
          <div class="actions">
            {#if downloading}
              <button class="button secondary" type="button" onclick={() => requestOcrCancel(tier)}>
                {t('downloadCancel')}
              </button>
            {:else if state !== 'ready' && state !== 'loaded' && state !== 'loading'}
              <button
                class="button secondary"
                type="button"
                aria-label={`${ocrLabel(tier)} ${state === 'partial' ? t('downloadResume') : t('modelDownload')}`}
                disabled={busy !== null}
                onclick={() => selectOcr(tier)}
              >
                {state === 'partial' ? t('downloadResume') : t('modelDownload')}
              </button>
            {:else if state === 'loading'}
              <p class="muted">{t('runtimeLoading')}</p>
            {:else if selectedOcrTier !== tier}
              <button
                class="button secondary"
                type="button"
                aria-label={`${ocrLabel(tier)} ${t('modelUse')}`}
                disabled={busy !== null}
                onclick={() => useOcr(tier)}
              >
                {t('modelUse')}
              </button>
            {/if}
            {#if state !== 'absent'}
              <button
                class="button secondary"
                type="button"
                aria-label={`${ocrLabel(tier)} ${t('modelDelete')}`}
                disabled={busy !== null}
                onclick={() => remove({ kind: 'ocr', id: tier })}
              >
                {t('modelDelete')}
              </button>
            {/if}
          </div>
        </li>
      {/each}
    </ul>
  </div>
</section>

<style>
  .model-block {
    display: grid;
    gap: 12px;
  }

  .section-head {
    display: grid;
    padding-top: 8px;
  }

  .model-heading {
    color: var(--opt-text, var(--text));
    font-size: 14px;
    font-weight: 400;
    line-height: 20px;
  }

  .models {
    display: grid;
  }

  .models li {
    min-height: 64px;
    padding: 12px 20px;
  }

  .models li + li {
    border-top: 1px solid var(--opt-separator, var(--hairline));
  }

  li {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-1) var(--space-3);
  }

  li > .summary {
    flex: 1;
  }

  li > :not(.summary, .actions) {
    flex-basis: 100%;
    order: 2;
  }

  .summary strong {
    color: var(--opt-text, var(--text));
    font-size: 13px;
    font-weight: 400;
    line-height: 20px;
  }

  .summary {
    display: grid;
    gap: 2px;
  }

  .summary-head {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: var(--space-2);
  }

  .badge {
    color: var(--accent-strong);
    font-size: 11px;
    font-weight: 700;
  }

  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-2);
  }

  .group > .muted,
  .group > .error {
    padding: 12px 20px;
  }

  .delete-note {
    margin: 0;
  }
</style>
