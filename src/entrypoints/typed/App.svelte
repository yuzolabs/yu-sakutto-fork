<script lang="ts">
  import { onMount, untrack } from 'svelte';
  import { browser } from 'wxt/browser';
  import { DEFAULT_MODEL_ID } from '@sakutto/models/catalog';
  import { sharedFolderNeedsUserAction, type EngineStatus } from '@/shared/engine-status';
  import FolderPermissionRestore from '@/ui/FolderPermissionRestore.svelte';
  import {
    isEngineError,
    isLocalServerError,
    isModelChangedError,
  } from '@sakutto/core/engine/errors';
  import { hasBuiltInTranslatorUi } from '@/shared/browser';
  import { currentUiLanguage, t } from '@/shared/i18n';
  import {
    CHROME_ONLY_LANGUAGES,
    displayLanguage,
    isChromeOnlyLanguage,
    type TargetLanguage,
  } from '@/shared/languages';
  import {
    isModelProgressMessage,
    requestEngineStatus,
    requestModelDownload,
    requestModelInspect,
    requestOpenStoredPdf,
  } from '@/shared/messages';
  import { currentExtensionOrigin } from '@/engine/local-server/permissions';
  import { deleteStoredPdf, storePdfBytes, sweepStoredPdfs } from '@/background/pdf-store';
  import { classifyLocalPdfFile, looksLikePdfBytes, MAX_PDF_BYTES } from '@/shared/pdf';
  import { hasLicenseConsent } from '@/shared/agreement';
  import type { Settings } from '@/shared/settings';
  import { loadSettings, saveSettings, subscribeSettings } from '@/shared/storage';
  import {
    applyPlainTextLineBreaks,
    plainTextTranslationInput,
    preparePlainTextForModel,
    type PlainTextBreakMap,
  } from '@/shared/plain-text-line-breaks';
  import {
    MAX_TYPED_CHARS,
    TYPED_AUTO_DELAY_MS,
    applyTypedChunk,
    canCopyTypedResult,
    copyTranslation,
    isTranslateShortcut,
    normalizeTypedInput,
    pdfTargetBlocked,
    planTypedTranslation,
    typedReadiness,
    type TypedReadiness,
  } from '@/shared/typed-translation';
  import LanguageField from '@/ui/LanguageField.svelte';
  import { displayTargetLanguage } from '@/ui/language-label';
  import { typedEngine } from './engine';
  import SourceBreakMarks from './SourceBreakMarks.svelte';

  let settings = $state<Settings | null>(null);
  let uiLanguage = $state(currentUiLanguage());
  let engineStatus = $state<EngineStatus | null>(null);
  let sourceText = $state('');
  let sourceEl = $state<HTMLTextAreaElement | null>(null);
  let result = $state('');
  let resultRaw = $state('');
  let resultMap = $state<PlainTextBreakMap | null>(null);
  let translating = $state(false);
  let resultError = $state(false);
  let resultErrorKey = $state<
    | 'typedFailed'
    | 'localServerUnreachable'
    | 'localServerTimeout'
    | 'localServerModelMissing'
    | 'localServerOllamaOrigins'
    | 'localServerFailed'
  >('typedFailed');
  let copied = $state(false);
  let copyFailed = $state(false);
  let downloadBusy = $state(false);
  let downloadFailed = $state(false);
  let abortController = $state<AbortController | null>(null);
  let mode = $state<'text' | 'pdf'>('text');
  let pdfBusy = $state(false);
  let pdfError = $state<
    'not-pdf' | 'too-large' | 'unreadable' | 'store-failed' | 'open-failed' | null
  >(null);
  let pdfOpened = $state(false);
  let pdfDragActive = $state(false);
  let pdfInput = $state<HTMLInputElement | null>(null);

  let targetLanguage = $derived<TargetLanguage>(settings?.targetLanguage ?? 'ja');
  let trimmed = $derived(normalizeTypedInput(sourceText));
  /* A target chosen for the text now in the box; it stops the automatic direction. */
  let pickedTarget = $state<TargetLanguage | null>(null);
  let plan = $derived(planTypedTranslation(targetLanguage, trimmed, pickedTarget));
  let textTarget = $derived(plan.targetLanguage);
  let composing = $state(false);
  let tooLong = $derived(trimmed.length > MAX_TYPED_CHARS);
  let readiness = $derived<TypedReadiness>(
    typedReadiness({
      consent: hasLicenseConsent(settings),
      modelState: engineStatus?.model.state ?? 'absent',
      plamoReady: engineStatus?.plamoReady ?? false,
      engineSource: settings?.engineSource ?? engineStatus?.engineSource ?? 'in-browser',
    }),
  );
  let folderNeedsAction = $derived(
    engineStatus ? sharedFolderNeedsUserAction(engineStatus) : false,
  );
  let chromeOnlyTarget = $derived(hasBuiltInTranslatorUi() && isChromeOnlyLanguage(textTarget));
  /**
   * A Chrome-only target reaches the reader's own routing, which asks the built-in translator
   * for it the same way a page does. Only a build with no built-in translator has nowhere to
   * send the PDF, so block the handoff there; a language pack the browser still needs to
   * install is reported by the translation path after the handoff.
   */
  let pdfChromeOnlyBlocked = $derived(pdfTargetBlocked(targetLanguage, hasBuiltInTranslatorUi()));
  let canTranslate = $derived(
    !translating && trimmed.length > 0 && !tooLong && !chromeOnlyTarget && readiness === 'ready',
  );
  let targetLabel = $derived(displayTargetLanguage(targetLanguage, uiLanguage));
  let textTargetLabel = $derived(displayTargetLanguage(textTarget, uiLanguage));
  /* Everything that changes what the engine would answer. */
  let requestKey = $derived(
    JSON.stringify([trimmed, textTarget, settings?.form, settings?.glossary]),
  );
  let autoRunnable = $derived(
    !composing && trimmed.length > 0 && !tooLong && !chromeOnlyTarget && readiness === 'ready',
  );
  let requestedKey: string | null = null;
  let resultTarget: TargetLanguage | null = null;
  let hasAnything = $derived(sourceText.length > 0 || result.length > 0);
  /* `wider` marks every hard line break in the source box so pasted OCR breaks are
     visible before translating; the translation itself is formatted like `keep`. */
  let widerMode = $derived(settings?.plainTextLineBreaks === 'wider');
  let pdfErrorText = $derived.by(() => {
    if (pdfError === null) return '';
    if (pdfError === 'not-pdf') return t('typedPdfNotPdf');
    if (pdfError === 'too-large') return t('pdfTooLarge');
    if (pdfError === 'unreadable') return t('pdfBroken');
    if (pdfError === 'store-failed') return t('typedPdfStoreFailed');
    return t('typedPdfOpenFailed');
  });

  async function refreshEngine() {
    engineStatus = await requestEngineStatus();
    if (!engineStatus) {
      const inspected = await requestModelInspect(DEFAULT_MODEL_ID);
      if (inspected) {
        engineStatus = {
          model: inspected,
          backend: null,
          tier: null,
          threads: null,
          parallel: null,
          plamoReady: inspected.state === 'loaded',
          chromeSupported: false,
          active: null,
        };
      }
    }
  }

  async function changeTarget(language: TargetLanguage) {
    try {
      settings = await saveSettings({ targetLanguage: language });
    } catch {
      return;
    }
    resetResult();
  }

  function pickTextTarget(language: TargetLanguage) {
    pickedTarget = trimmed.length > 0 ? language : null;
    void changeTarget(language);
  }

  function applyResult(raw: string) {
    resultRaw = raw;
    if (!resultMap) {
      result = raw;
      return;
    }
    result = applyPlainTextLineBreaks(
      resultMap.modelText,
      raw,
      resultMap,
      settings?.plainTextLineBreaks ?? 'none',
    );
  }

  /**
   * Refreshes the existing translation after the display setting changes. Switching away
   * from `none` may not have a break map yet because that mode sends the source as-is; build
   * it from the same typed snapshot then remap, without asking the engine again.
   */
  function refreshResultForLineBreaks() {
    if (resultError || resultRaw.trim().length === 0) return;
    const mode = settings?.plainTextLineBreaks ?? 'none';
    if (mode !== 'none' && !resultMap) {
      resultMap = preparePlainTextForModel(trimmed).breakMap;
    }
    applyResult(resultRaw);
  }

  function resetResult() {
    result = '';
    resultRaw = '';
    resultMap = null;
    resultError = false;
    resultErrorKey = 'typedFailed';
    copied = false;
    copyFailed = false;
  }

  function typedServerErrorKey(
    error: unknown,
  ):
    | 'typedFailed'
    | 'localServerUnreachable'
    | 'localServerTimeout'
    | 'localServerModelMissing'
    | 'localServerOllamaOrigins'
    | 'localServerFailed' {
    if (!isLocalServerError(error)) return 'typedFailed';
    if (error.code === 'server-unavailable') return 'localServerUnreachable';
    if (error.code === 'server-timeout') return 'localServerTimeout';
    if (error.code === 'server-model-missing') return 'localServerModelMissing';
    if (error.code === 'server-ollama-origins') return 'localServerOllamaOrigins';
    return 'localServerFailed';
  }

  function resultErrorMessage(): string {
    return resultErrorKey === 'localServerOllamaOrigins'
      ? t(resultErrorKey, [currentExtensionOrigin()])
      : t(resultErrorKey);
  }

  function clearBoth() {
    abortController?.abort();
    abortController = null;
    translating = false;
    sourceText = '';
    pickedTarget = null;
    resetResult();
  }

  async function translateTyped() {
    if (!canTranslate) return;
    abortController?.abort();
    const controller = new AbortController();
    abortController = controller;
    translating = true;
    requestedKey = requestKey;
    resultTarget = textTarget;
    resetResult();
    const mode = settings?.plainTextLineBreaks ?? 'none';
    const { engineText, breakMap } = plainTextTranslationInput(trimmed, mode);
    resultMap = breakMap;
    let folded = { text: '', failed: false };
    try {
      const segments = [{ id: 'typed', text: engineText }];
      for await (const chunk of typedEngine.translate(segments, {
        tgt: textTarget,
        form: settings?.form ?? 'polite',
        priority: 0,
        signal: controller.signal,
        ...(settings && settings.glossary.length > 0 ? { glossary: settings.glossary } : {}),
      })) {
        folded = applyTypedChunk(folded, chunk);
        applyResult(folded.text);
        if (folded.failed) resultError = true;
      }
      if (folded.text.trim().length === 0) resultError = true;
    } catch (error) {
      if (!controller.signal.aborted) {
        resultError = true;
        if (isModelChangedError(error)) result = '';
        resultErrorKey = typedServerErrorKey(error);
        if (isEngineError(error)) await refreshEngine();
      }
    } finally {
      if (abortController === controller) {
        translating = false;
        abortController = null;
      }
    }
  }

  function stop() {
    abortController?.abort();
    abortController = null;
    translating = false;
  }

  // A changed request supersedes the one in flight.
  $effect(() => {
    void requestKey;
    untrack(() => {
      stop();
      requestedKey = null;
      if (trimmed.length === 0) pickedTarget = null;
      if (trimmed.length === 0 || textTarget !== resultTarget) resetResult();
    });
  });

  // Translates once typing pauses. A change in readiness alone never aborts or repeats.
  $effect(() => {
    const key = requestKey;
    if (!autoRunnable) return;
    const timer = setTimeout(() => {
      if (key !== requestedKey) void translateTyped();
    }, TYPED_AUTO_DELAY_MS);
    return () => clearTimeout(timer);
  });

  function onSourceKeydown(event: KeyboardEvent) {
    if (!isTranslateShortcut(event)) return;
    if (!canTranslate) return;
    event.preventDefault();
    void translateTyped();
  }

  async function copyResult() {
    if (!canCopyTypedResult(result, resultError)) return;
    copyFailed = false;
    copied = false;
    const ok = await copyTranslation(
      result,
      typeof navigator === 'undefined' ? null : navigator.clipboard,
      resultError,
    );
    if (ok) copied = true;
    else copyFailed = true;
  }

  /**
   * Turns the comparison around: what was translated becomes the text to translate, and
   * the target flips to the other half of the pair. Without this the swap only moved a
   * label, and the reader had to select the result and paste it back by hand. The saved
   * target, which pages use too, is left alone.
   */
  function swap() {
    if (!plan.other) return;
    const carried = result.trim();
    stop();
    resetResult();
    const next = plan.other;
    if (carried.length > 0) sourceText = carried;
    pickedTarget = normalizeTypedInput(sourceText).length > 0 ? next : null;
    if (pickedTarget === null) void changeTarget(next);
  }

  function switchMode(next: 'text' | 'pdf') {
    mode = next;
    pdfDragActive = false;
  }

  function openPdfPicker() {
    if (pdfChromeOnlyBlocked) return;
    pdfInput?.click();
  }

  function onPdfPicked(event: Event) {
    const input = event.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (file) void handOffPdf(file);
  }

  function onPdfDragOver(event: DragEvent) {
    event.preventDefault();
    if (pdfBusy || pdfChromeOnlyBlocked) return;
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
    pdfDragActive = true;
  }

  function onPdfDragLeave(event: DragEvent) {
    const next = event.relatedTarget;
    if (
      next instanceof Node &&
      event.currentTarget instanceof Node &&
      event.currentTarget.contains(next)
    ) {
      return;
    }
    pdfDragActive = false;
  }

  function onPdfDrop(event: DragEvent) {
    event.preventDefault();
    pdfDragActive = false;
    if (pdfBusy || pdfChromeOnlyBlocked) return;
    const file = event.dataTransfer?.files?.[0];
    if (file) void handOffPdf(file);
  }

  /**
   * Stores a local PDF through the same OPFS pipeline the popup uses, then asks the
   * background to open the reader on its id. The bytes never travel through a runtime
   * message, so a document near `MAX_PDF_BYTES` is not limited by the message size.
   */
  async function handOffPdf(file: File) {
    if (pdfBusy || pdfChromeOnlyBlocked) return;
    pdfError = null;
    pdfOpened = false;

    const kind = classifyLocalPdfFile(file);
    if (kind === 'too-large') {
      pdfError = 'too-large';
      return;
    }
    if (kind === 'not-pdf') {
      pdfError = 'not-pdf';
      return;
    }

    pdfBusy = true;
    try {
      let bytes: Uint8Array;
      try {
        bytes = new Uint8Array(await file.arrayBuffer());
      } catch {
        pdfError = 'unreadable';
        return;
      }
      if (bytes.byteLength > MAX_PDF_BYTES) {
        pdfError = 'too-large';
        return;
      }
      if (!looksLikePdfBytes(bytes)) {
        pdfError = 'unreadable';
        return;
      }

      await sweepStoredPdfs();
      const stored = await storePdfBytes(bytes, file.name);
      if (!stored.ok) {
        pdfError =
          stored.reason === 'too-large'
            ? 'too-large'
            : stored.reason === 'store-failed'
              ? 'store-failed'
              : 'unreadable';
        return;
      }

      const opened = await requestOpenStoredPdf(stored.id);
      if (!opened.opened) {
        await deleteStoredPdf(stored.id).catch(() => undefined);
        pdfError = opened.reason === 'store-failed' ? 'store-failed' : 'open-failed';
        return;
      }
      pdfOpened = true;
    } catch {
      pdfError = 'store-failed';
    } finally {
      pdfBusy = false;
    }
  }

  async function startDownload() {
    if (downloadBusy) return;
    downloadBusy = true;
    downloadFailed = false;
    try {
      const started = await requestModelDownload(DEFAULT_MODEL_ID);
      if (!started) downloadFailed = true;
    } catch {
      downloadFailed = true;
    } finally {
      downloadBusy = false;
      await refreshEngine();
    }
  }

  function openOnboarding() {
    void browser.tabs
      .create({ url: browser.runtime.getURL('/onboarding.html') })
      .catch(() => undefined);
  }

  function openOptions() {
    void browser.runtime.openOptionsPage().catch(() => undefined);
  }

  onMount(() => {
    const unsubscribeSettings = subscribeSettings((next) => {
      settings = next;
      refreshResultForLineBreaks();
    });
    const onMessage = (message: unknown) => {
      if (!isModelProgressMessage(message)) return;
      void refreshEngine();
    };
    browser.runtime.onMessage.addListener(onMessage);

    void loadSettings()
      .then((loaded) => {
        settings = loaded;
      })
      .catch(() => undefined)
      .then(() => refreshEngine())
      .catch(() => undefined);

    return () => {
      unsubscribeSettings();
      browser.runtime.onMessage.removeListener(onMessage);
      abortController?.abort();
    };
  });

  const chromeOnlyNames = CHROME_ONLY_LANGUAGES.map((code) => displayLanguage(code, uiLanguage));
</script>

<main class="page">
  <header class="page-header">
    <img src="/icon/48.png" alt="" width="40" height="40" />
    <div class="page-title">
      <h1>{t('extensionName')}</h1>
      {#if mode === 'text'}
        <p class="muted lead">{t('typedLead')}</p>
      {/if}
    </div>
  </header>

  <div class="mode-switch" role="radiogroup" aria-label={t('typedModeLabel')}>
    <label class:active={mode === 'text'}>
      <input
        type="radio"
        name="typed-mode"
        value="text"
        checked={mode === 'text'}
        onchange={() => switchMode('text')}
      />
      <span>{t('typedModeText')}</span>
    </label>
    <label class:active={mode === 'pdf'}>
      <input
        type="radio"
        name="typed-mode"
        value="pdf"
        checked={mode === 'pdf'}
        onchange={() => switchMode('pdf')}
      />
      <span>{t('pdfReaderTitle')}</span>
    </label>
  </div>

  <section
    id="typed-panel-text"
    class="mode-panel workspace"
    aria-labelledby="typed-heading"
    hidden={mode !== 'text'}
  >
    <h2 id="typed-heading" class="visually-hidden">{t('typedHeading')}</h2>

    <div class="direction">
      <LanguageField value={textTarget} {uiLanguage} onChange={pickTextTarget} />
      <button
        class="swap"
        type="button"
        onclick={swap}
        aria-label={t('typedSwap')}
        title={t('typedSwap')}
      >
        ⇄
      </button>
      <p class="muted hint">{t('typedDirectionHint', [textTargetLabel])}</p>
    </div>

    <div class="compare">
      <section class="pane" aria-labelledby="typed-source-title">
        <div class="pane-head">
          <h2 id="typed-source-title">{t('typedSourceLabel')}</h2>
          <span class="pane-note">{t('typedDetectSource')}</span>
          <button class="pane-action" type="button" onclick={clearBoth} disabled={!hasAnything}>
            {t('typedClear')}
          </button>
        </div>
        <div class="source-box" class:break-marks={widerMode}>
          <textarea
            bind:this={sourceEl}
            bind:value={sourceText}
            aria-labelledby="typed-source-title"
            aria-describedby="typed-counter"
            spellcheck="false"
            placeholder={t('typedPlaceholder')}
            oncompositionstart={() => (composing = true)}
            oncompositionend={() => (composing = false)}
            onkeydown={onSourceKeydown}></textarea>
          <SourceBreakMarks text={sourceText} enabled={widerMode} source={sourceEl} />
        </div>
        <div class="pane-foot">
          {#if widerMode && sourceText.length > 0}
            <p class="legend">{t('typedSourceBreakLegend')}</p>
          {/if}
          <p id="typed-counter" class="counter" class:over={tooLong}>
            {t('typedCounter', [String(trimmed.length), String(MAX_TYPED_CHARS)])}
          </p>
        </div>
        {#if tooLong}
          <p class="error" role="alert">{t('typedTooLong', [String(MAX_TYPED_CHARS)])}</p>
        {/if}
      </section>

      <section
        class="pane output"
        aria-labelledby="typed-result-title"
        aria-busy={translating ? 'true' : 'false'}
      >
        <div class="pane-head">
          <h2 id="typed-result-title">{t('typedResultHeading')}</h2>
          <span class="pane-note">{textTargetLabel}</span>
          <button
            class="pane-action"
            type="button"
            onclick={copyResult}
            disabled={!canCopyTypedResult(result, resultError)}
          >
            {copied ? t('typedCopied') : t('typedCopy')}
          </button>
        </div>

        {#if chromeOnlyTarget}
          <p class="muted note" role="status">{t('typedChromeOnlyTarget', [textTargetLabel])}</p>
        {:else if readiness === 'no-consent'}
          <div class="gate">
            <p>{t('typedNeedsConsent')}</p>
            <button class="button" type="button" onclick={openOnboarding}>
              {t('typedOpenOnboarding')}
            </button>
          </div>
        {:else if readiness === 'model-absent' || readiness === 'model-partial'}
          <div class="gate">
            <p>{readiness === 'model-partial' ? t('typedModelPartial') : t('typedModelMissing')}</p>
            <button class="button" type="button" onclick={startDownload} disabled={downloadBusy}>
              {readiness === 'model-partial' ? t('downloadResume') : t('typedDownloadModel')}
            </button>
            {#if downloadFailed}
              <p class="error" role="alert">{t('errorAction')}</p>
            {/if}
          </div>
        {:else if readiness === 'model-busy'}
          <p class="muted note" role="status">{t('typedModelBusy')}</p>
        {:else if readiness === 'model-error'}
          <p class="error note" role="alert">{t('typedModelError')}</p>
        {:else if resultError}
          <p class="error note" role="alert">{resultErrorMessage()}</p>
        {:else if result.trim().length > 0}
          <output class="result" lang={textTarget} aria-labelledby="typed-result-title">
            {result}
          </output>
        {:else}
          <p class="muted empty">{t('typedResultEmpty')}</p>
        {/if}

        <div class="pane-foot">
          <p class="status" role="status">{translating ? t('typedTranslating') : ''}</p>
        </div>
      </section>
    </div>

    <div class="run">
      <div class="run-status">
        {#if copyFailed}
          <p class="error" role="alert">{t('typedCopyFailed')}</p>
        {/if}
      </div>
      <p class="muted shortcut">{t('typedRunHint')}</p>
      {#if translating}
        <button class="button secondary" type="button" onclick={stop}>{t('typedStop')}</button>
      {:else}
        <button class="button" type="button" onclick={translateTyped} disabled={!canTranslate}>
          {t('typedTranslate')}
        </button>
      {/if}
    </div>
  </section>

  <section
    id="typed-panel-pdf"
    class="mode-panel"
    aria-labelledby="typed-pdf-heading"
    hidden={mode !== 'pdf'}
  >
    <div class="group pdf-card">
      <div class="setting">
        <div class="setting-text">
          <span class="setting-label">{t('targetLanguageLabel')}</span>
          <span class="setting-desc">{t('typedDirectionHint', [targetLabel])}</span>
        </div>
        <div class="setting-control">
          <LanguageField value={targetLanguage} {uiLanguage} onChange={changeTarget} />
        </div>
      </div>

      {#if pdfChromeOnlyBlocked}
        <p class="error note" role="alert" data-sakutto="typed-pdf-chrome-only">
          {t('typedPdfChromeOnlyUnavailable', [targetLabel])}
        </p>
      {/if}

      <div class="setting stack">
        <div class="setting-text">
          <h2 id="typed-pdf-heading" class="setting-label">{t('typedPdfHeading')}</h2>
          <span class="setting-desc">{t('typedPdfLead')}</span>
        </div>

        <div
          class="pdf-drop"
          class:active={pdfDragActive}
          class:busy={pdfBusy}
          class:blocked={pdfChromeOnlyBlocked}
          role="group"
          aria-label={t('typedPdfDrop')}
          aria-busy={pdfBusy ? 'true' : 'false'}
          ondragover={onPdfDragOver}
          ondragleave={onPdfDragLeave}
          ondrop={onPdfDrop}
        >
          <input
            bind:this={pdfInput}
            id="typed-pdf-file"
            class="visually-hidden"
            type="file"
            accept="application/pdf,.pdf"
            onchange={onPdfPicked}
            disabled={pdfBusy || pdfChromeOnlyBlocked}
          />
          <p class="pdf-drop-hint">{t('typedPdfDrop')}</p>
          <button
            class="button"
            type="button"
            onclick={openPdfPicker}
            disabled={pdfBusy || pdfChromeOnlyBlocked}
          >
            {t('pdfChooseFile')}
          </button>
        </div>

        {#if pdfBusy}
          <p class="status" role="status">{t('typedPdfReading')}</p>
        {/if}
        {#if pdfErrorText.length > 0}
          <p class="error" role="alert" data-sakutto="typed-pdf-error">{pdfErrorText}</p>
        {/if}
        {#if pdfOpened}
          <p class="status" role="status" data-sakutto="typed-pdf-opened">{t('typedPdfOpened')}</p>
        {/if}
      </div>
    </div>
  </section>

  {#if folderNeedsAction}
    <FolderPermissionRestore
      folder={engineStatus?.sharedFolder}
      modelId={DEFAULT_MODEL_ID}
      compact
      onRestored={refreshEngine}
    />
  {/if}

  <footer class="footer">
    <button class="link-button" type="button" onclick={openOptions}>{t('openOptions')}</button>
    <p class="notice">{t('machineTranslationNotice')}</p>
    <p class="notice">{t('unofficialNotice')}</p>
    {#if hasBuiltInTranslatorUi()}
      <p class="notice">{t('typedChromeOnlyNote', [chromeOnlyNames.join(t('listSeparator'))])}</p>
    {/if}
  </footer>
</main>

<style>
  .page {
    /* One hairline colour for the whole page: rules replace the boxes that used to carry
       the structure. */
    --rule: var(--opt-separator);
    /* The typed page is a two-pane workspace, not a settings form, so it gets a wider
       canvas than the options column. The viewport margin keeps it off the window edge. */
    --typed-text-line-height: 1.8;
    --typed-text-padding-top: var(--space-2);
    --typed-pane-min-height: clamp(320px, 42vh, 460px);
    display: grid;
    align-content: start;
    gap: var(--space-4);
    width: min(1200px, calc(100vw - 48px));
    margin: 0 auto;
    padding: var(--space-6) 0 var(--space-4);
  }

  .page-header {
    display: flex;
    align-items: center;
    gap: var(--space-3);
    min-height: 56px;
    padding: 0 var(--space-1);
  }

  .page-header img {
    flex: none;
    border-radius: 6px;
  }

  .page-title {
    display: grid;
    gap: 2px;
    min-width: 0;
  }

  .lead {
    max-width: 640px;
  }

  .visually-hidden {
    position: absolute;
    width: 1px;
    height: 1px;
    margin: -1px;
    padding: 0;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
  }

  h1 {
    font-size: 22px;
    font-weight: 500;
    letter-spacing: 0.25px;
    line-height: 1.3;
  }

  h2 {
    color: var(--muted);
    font-size: 11px;
    font-weight: 700;
    letter-spacing: 0.06em;
    text-transform: uppercase;
  }

  .mode-switch {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 2px;
    width: min(320px, 100%);
    padding: 3px;
    border-radius: 9px;
    background: var(--surface-muted);
  }

  .mode-switch label {
    position: relative;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-height: 32px;
    padding: 4px 12px;
    border-radius: 6px;
    color: var(--opt-muted);
    line-height: 1.25;
    cursor: pointer;
  }

  .mode-switch label.active {
    background: var(--opt-card-bg);
    box-shadow:
      0 0 0 1px var(--hairline),
      0 1px 2px rgb(16 24 40 / 0.14);
    color: var(--opt-text);
    font-weight: 600;
  }

  @media (prefers-color-scheme: dark) {
    .mode-switch label.active {
      background: color-mix(in srgb, var(--text) 16%, var(--surface-muted));
      box-shadow: 0 0 0 1px color-mix(in srgb, var(--text) 24%, var(--surface-muted));
    }
  }

  .mode-switch input {
    position: absolute;
    inset: 0;
    margin: 0;
    opacity: 0;
    cursor: pointer;
  }

  .mode-switch label:has(input:focus-visible) {
    outline: 2px solid var(--accent);
    outline-offset: -2px;
  }

  .mode-panel {
    display: grid;
    gap: var(--space-4);
  }

  .mode-panel[hidden] {
    display: none;
  }

  .direction {
    display: flex;
    flex-wrap: wrap;
    align-items: end;
    gap: var(--space-2) var(--space-3);
    padding: 12px 20px;
    border-radius: var(--opt-card-radius);
    background: var(--opt-card-bg);
    box-shadow: var(--opt-card-shadow);
  }

  .direction :global(.field) {
    min-width: 200px;
  }

  .swap {
    min-width: 44px;
    padding: 9px 10px;
    border: 1px solid var(--rule);
    border-radius: var(--radius-sm);
    background: transparent;
    color: var(--text);
    font-size: 16px;
    line-height: 1;
  }

  .swap:hover {
    background: var(--surface-muted);
  }

  .hint {
    flex: 1 1 240px;
    padding-bottom: 8px;
    font-size: 12px;
  }

  .compare {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
    gap: 0;
    overflow: hidden;
    border-radius: var(--opt-card-radius);
    background: var(--opt-card-bg);
    box-shadow: var(--opt-card-shadow);
  }

  /* The panes are two halves of one sheet: a single vertical rule between them. */
  .pane {
    display: grid;
    align-content: start;
    gap: var(--space-2);
    min-width: 0;
    padding: var(--space-4) var(--space-5) var(--space-3);
  }

  .pane.output {
    border-left: 1px solid var(--rule);
  }

  .pane-head {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    min-height: 30px;
    padding-bottom: var(--space-2);
    border-bottom: 1px solid var(--rule);
    margin-bottom: var(--space-1);
  }

  .pane-note {
    flex: 1 1 auto;
    color: var(--muted);
    font-size: 11px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .pane-action {
    flex: none;
    min-height: 0;
    padding: 2px 2px;
    border: 0;
    background: none;
    color: var(--accent-strong);
    font-size: 12px;
    font-weight: 600;
    text-decoration: underline;
    text-underline-offset: 2px;
  }

  .pane-action:hover:not(:disabled) {
    background: none;
    color: var(--accent);
  }

  .pane-action:disabled {
    color: var(--muted);
    text-decoration: none;
    opacity: 1;
  }

  .source-box {
    position: relative;
  }

  /* The break-mark mirror copies the textarea's box, so these two values are shared. */
  .source-box :global(.break-mirror) {
    padding-top: var(--typed-text-padding-top);
    line-height: var(--typed-text-line-height);
  }

  textarea {
    display: block;
    width: 100%;
    min-height: var(--typed-pane-min-height);
    padding: var(--typed-text-padding-top) 0 0;
    border: 0;
    background: transparent;
    color: var(--text);
    font: inherit;
    line-height: var(--typed-text-line-height);
    resize: vertical;
  }

  /* A gutter keeps the `wider` chips off the text, so a chip never covers the end of
     a line — the very place the reader is asked to inspect. The marks mirror reads the
     same value and matches the textarea's wrap width. */
  .source-box.break-marks {
    --source-break-gutter: 2em;
  }

  .source-box.break-marks textarea {
    padding-right: var(--source-break-gutter);
  }

  .result {
    display: block;
    min-height: var(--typed-pane-min-height);
    padding: var(--typed-text-padding-top) 0 0;
    color: var(--text);
    line-height: var(--typed-text-line-height);
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }

  .empty {
    min-height: var(--typed-pane-min-height);
    padding: var(--typed-text-padding-top) 0 0;
    font-size: 12px;
    line-height: var(--typed-text-line-height);
  }

  .note {
    font-size: 12px;
    line-height: 1.6;
  }

  .pane-foot {
    display: flex;
    justify-content: flex-end;
    min-height: 18px;
  }

  .legend {
    margin-right: auto;
    color: var(--muted);
    font-size: 12px;
  }

  .counter,
  .status,
  .shortcut {
    font-size: 12px;
  }

  .counter.over {
    color: var(--danger);
  }

  .status {
    color: var(--muted);
  }

  .gate {
    display: grid;
    gap: var(--space-2);
    justify-items: start;
    padding: var(--space-3) 0 0;
    border-top: 1px solid var(--rule);
    font-size: 12px;
    line-height: 1.6;
  }

  .run {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: var(--space-3);
    padding: 12px 20px;
    border-radius: var(--opt-card-radius);
    background: var(--opt-card-bg);
    box-shadow: var(--opt-card-shadow);
  }

  .pdf-card h2 {
    color: var(--opt-text);
    font-size: 14px;
    font-weight: 400;
    letter-spacing: normal;
    line-height: 20px;
    text-transform: none;
  }

  /* The setting row already names the target, so the field's own label is redundant. */
  .pdf-card .setting-control :global(.field) {
    gap: 0;
  }

  .pdf-card .setting-control :global(.field > span) {
    display: none;
  }

  .pdf-card .button {
    min-height: 36px;
    padding: 0 16px;
    border-radius: 100px;
    font-size: 13px;
    font-weight: 500;
  }

  .pdf-drop {
    display: grid;
    align-content: center;
    gap: var(--space-3);
    justify-items: center;
    min-height: clamp(200px, 28vh, 280px);
    padding: var(--space-6);
    border: 1px dashed var(--opt-control-border);
    border-radius: var(--opt-card-radius);
    background: color-mix(in srgb, var(--surface-muted) 55%, transparent);
    text-align: center;
    transition:
      border-color 0.12s,
      background-color 0.12s;
  }

  .pdf-drop.active {
    border-color: var(--accent);
    background: color-mix(in srgb, var(--accent) 8%, var(--opt-card-bg));
  }

  .pdf-drop.busy,
  .pdf-drop.blocked {
    opacity: 0.7;
  }

  .pdf-drop-hint {
    margin: 0;
    color: var(--opt-muted);
    font-size: 13px;
    line-height: 20px;
  }

  .run-status {
    margin-right: auto;
  }

  .footer {
    display: grid;
    gap: var(--space-1);
    padding-top: var(--space-3);
    border-top: 1px solid var(--rule);
  }

  /* One column keeps both boxes wide enough to read; stacking source above result is the
     order the comparison is read in anyway. The vertical rule becomes a horizontal one so
     the two halves stay visually separate. */
  @media (max-width: 720px) {
    .compare {
      grid-template-columns: minmax(0, 1fr);
    }

    .pane {
      padding: var(--space-4) var(--space-5) var(--space-3);
    }

    .pane.output {
      padding-top: var(--space-5);
      border-top: 1px solid var(--rule);
      border-left: 0;
    }
  }

  @media (max-width: 480px) {
    .page {
      width: min(1200px, calc(100% - var(--space-5)));
      padding: var(--space-5) 0 var(--space-4);
    }

    .run {
      flex-wrap: wrap;
      justify-content: flex-start;
    }

    .shortcut {
      flex-basis: 100%;
      order: 3;
    }
  }
</style>
