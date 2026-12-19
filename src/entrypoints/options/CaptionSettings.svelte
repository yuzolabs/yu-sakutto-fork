<script lang="ts">
  import { t } from '@/shared/i18n';
  import {
    VIDEO_CAPTION_SIZE_MAX,
    VIDEO_CAPTION_SIZE_MIN,
    normalizeVideoCaptionSize,
    type Settings,
    type SettingsPatch,
  } from '@/shared/settings';
  import { parseCaptionCustomHost } from '@/captions/custom-hosts';
  import { CAPTION_PREVIEW_PLAYER_PX, captionOverlayFontPx } from '@/captions/overlay';
  import {
    requestCaptionCustomHostAccess,
    revokeCaptionCustomHostAccess,
  } from '@/captions/register-custom';
  import { resolveCaptionToggle } from '@/captions/sites';

  interface Props {
    settings: Settings;
    onChange: (patch: SettingsPatch) => void;
    onPermissionDenied?: () => void;
  }

  let { settings, onChange, onPermissionDenied }: Props = $props();

  let captionDenied = $state(false);
  let customHostInput = $state('');
  let customHostWildcard = $state(false);
  let customHostError = $state<'invalid' | 'denied' | null>(null);

  let previewSize = $derived(settings.videoCaptionSize);
  const previewFontPx = $derived(
    captionOverlayFontPx(CAPTION_PREVIEW_PLAYER_PX, undefined, previewSize),
  );

  function setCaptions(event: Event): void {
    const input = event.currentTarget as HTMLInputElement;
    captionDenied = false;
    void (async () => {
      // User gesture: resolveCaptionToggle must call permissions.request with no prior pause.
      const result = await resolveCaptionToggle(input.checked);
      input.checked = result.on;
      if (result.denied) {
        captionDenied = true;
        onPermissionDenied?.();
        return;
      }
      onChange({ translateVideoCaptions: result.on });
    })();
  }

  function updateVideoCaptionSize(event: Event) {
    const input = event.currentTarget as HTMLInputElement;
    const size = normalizeVideoCaptionSize(input.value);
    previewSize = size;
    onChange({ videoCaptionSize: size });
  }

  function addCustomHost(): void {
    customHostError = null;
    const raw = customHostInput.trim();
    const withWildcard =
      customHostWildcard && !raw.startsWith('*.') ? `*.${raw.replace(/^www\./, '')}` : raw;
    const parsed = parseCaptionCustomHost(withWildcard);
    if (!parsed) {
      customHostError = 'invalid';
      return;
    }
    if (settings.captionCustomHosts.includes(parsed)) {
      customHostInput = '';
      return;
    }
    void (async () => {
      // User gesture: permissions.request must be the first extension call.
      const granted = await requestCaptionCustomHostAccess(parsed);
      if (!granted) {
        customHostError = 'denied';
        return;
      }
      onChange({ captionCustomHosts: [...settings.captionCustomHosts, parsed] });
      customHostInput = '';
    })();
  }

  function removeCustomHost(entry: string): void {
    void (async () => {
      await revokeCaptionCustomHostAccess(entry);
      onChange({
        captionCustomHosts: settings.captionCustomHosts.filter((host) => host !== entry),
      });
    })();
  }
</script>

<div class="group">
  <label class="setting">
    <span class="setting-text">
      <span class="setting-label">{t('videoCaptionsSetting')}</span>
    </span>
    <input
      class="switch"
      type="checkbox"
      role="switch"
      data-sakutto="video-captions"
      checked={settings.translateVideoCaptions}
      onchange={setCaptions}
    />
  </label>
  {#if captionDenied}
    <p class="setting-error" role="alert" data-sakutto="video-captions-denied">
      {t('videoCaptionsPermissionDenied')}
    </p>
  {/if}

  {#if settings.translateVideoCaptions}
    <div class="setting stack sub" data-sakutto="video-captions-size">
      <span class="setting-label">{t('videoCaptionsSizeLabel')}</span>
      <div class="size-body">
        <input
          type="range"
          min={VIDEO_CAPTION_SIZE_MIN}
          max={VIDEO_CAPTION_SIZE_MAX}
          step="1"
          value={settings.videoCaptionSize}
          aria-label={t('videoCaptionsSizeLabel')}
          data-sakutto="video-captions-size-slider"
          oninput={updateVideoCaptionSize}
        />
        <span class="size-value" aria-hidden="true">{previewSize}%</span>
        <div class="caption-preview-player" aria-hidden="true">
          <div class="caption-preview-lines" style:font-size="{previewFontPx}px">
            {#if settings.videoCaptionDisplay === 'bilingual'}
              <div class="caption-preview-original">The north window sells tickets.</div>
            {/if}
            <div class="caption-preview-translation">北側窓口では切符を売っています。</div>
          </div>
        </div>
      </div>
    </div>

    <label class="setting sub">
      <span class="setting-text">
        <span class="setting-label">{t('videoCaptionsShowOriginalSetting')}</span>
      </span>
      <input
        class="switch"
        type="checkbox"
        role="switch"
        data-sakutto="video-captions-original"
        checked={settings.videoCaptionDisplay === 'bilingual'}
        onchange={(event) =>
          onChange({
            videoCaptionDisplay: (event.currentTarget as HTMLInputElement).checked
              ? 'bilingual'
              : 'replace',
          })}
      />
    </label>

    <label class="setting sub">
      <span class="setting-text">
        <span class="setting-label">{t('videoCaptionsOriginalToggleSetting')}</span>
      </span>
      <input
        class="switch"
        type="checkbox"
        role="switch"
        data-sakutto="video-captions-original-toggle"
        checked={settings.videoCaptionOriginalToggle}
        onchange={(event) =>
          onChange({
            videoCaptionOriginalToggle: (event.currentTarget as HTMLInputElement).checked,
          })}
      />
    </label>

    <div class="setting sub" data-sakutto="video-captions-position">
      <div class="setting-text">
        <span class="setting-label">{t('videoCaptionsPositionLabel')}</span>
      </div>
      <button
        type="button"
        class="button secondary"
        data-sakutto="video-captions-position-reset"
        onclick={() => onChange({ videoCaptionPositions: {} })}
      >
        {t('videoCaptionsPositionReset')}
      </button>
    </div>

    <div class="setting stack sub" data-sakutto="caption-custom-hosts">
      <div class="setting-text">
        <span class="setting-label">{t('videoCaptionsCustomSitesLabel')}</span>
      </div>
      {#if settings.captionCustomHosts.length > 0}
        <ul class="host-list">
          {#each settings.captionCustomHosts as host (host)}
            <li>
              <span>{host}</span>
              <button
                type="button"
                class="link-button"
                data-sakutto="caption-custom-host-remove"
                onclick={() => removeCustomHost(host)}
              >
                {t('videoCaptionsCustomHostRemove')}
              </button>
            </li>
          {/each}
        </ul>
      {/if}
      <div class="host-row">
        <input
          type="text"
          value={customHostInput}
          placeholder={t('videoCaptionsCustomHostPlaceholder')}
          aria-label={t('videoCaptionsCustomSitesLabel')}
          data-sakutto="caption-custom-host"
          autocomplete="off"
          spellcheck="false"
          oninput={(event) => {
            customHostInput = (event.currentTarget as HTMLInputElement).value;
            customHostError = null;
          }}
          onkeydown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault();
              addCustomHost();
            }
          }}
        />
        <button
          type="button"
          class="button secondary"
          data-sakutto="caption-custom-host-add"
          onclick={addCustomHost}
        >
          {t('videoCaptionsCustomHostAdd')}
        </button>
      </div>
      <label class="check">
        <input
          type="checkbox"
          data-sakutto="caption-custom-host-subdomains"
          checked={customHostWildcard}
          onchange={(event) => {
            customHostWildcard = (event.currentTarget as HTMLInputElement).checked;
          }}
        />
        <span>{t('videoCaptionsCustomHostSubdomains')}</span>
      </label>
      {#if customHostError === 'invalid'}
        <p class="setting-error" role="alert" data-sakutto="caption-custom-host-invalid">
          {t('videoCaptionsCustomHostInvalid')}
        </p>
      {/if}
      {#if customHostError === 'denied'}
        <p class="setting-error" role="alert" data-sakutto="caption-custom-host-denied">
          {t('videoCaptionsCustomHostDenied')}
        </p>
      {/if}
    </div>
  {/if}
</div>

<style>
  .size-value {
    min-width: 4ch;
    text-align: right;
    color: var(--muted);
    font-variant-numeric: tabular-nums;
  }

  .size-body {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr);
    align-items: center;
    gap: var(--space-5);
  }

  input[type='range'] {
    width: 100%;
  }

  .caption-preview-player {
    display: grid;
    align-items: end;
    justify-items: center;
    min-height: 132px;
    padding: 12px 10px 18px;
    border-radius: var(--radius-sm);
    background: linear-gradient(180deg, #1e293b 0%, #0f172a 100%);
    color: #fff;
  }

  .caption-preview-lines {
    display: grid;
    gap: 6px;
    justify-items: center;
    text-align: center;
    line-height: 1.35;
    font-family: 'Segoe UI', 'Hiragino Sans', 'Noto Sans JP', sans-serif;
  }

  .caption-preview-original,
  .caption-preview-translation {
    max-width: 100%;
    padding: 0.18em 0.55em;
    border-radius: 0.28em;
    background: rgb(8 8 8 / 92%);
  }

  .caption-preview-original {
    font-size: 0.68em;
    background: rgb(8 8 8 / 82%);
  }

  .caption-preview-translation {
    font-weight: 500;
  }

  .host-list {
    display: grid;
    gap: var(--space-1);
  }

  .host-list li {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-2);
  }

  .host-row {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    gap: var(--space-2);
  }

  .host-row input {
    max-width: none;
  }

  .check {
    display: flex;
    align-items: center;
    gap: var(--space-2);
  }

  @media (max-width: 640px) {
    .size-body {
      grid-template-columns: minmax(0, 1fr) auto;
      gap: var(--space-2);
    }
  }
</style>
