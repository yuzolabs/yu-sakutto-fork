<script lang="ts">
  import { resolveXBodyToggle, xBodySupported } from '@/dom/x-body/sites';
  import { t } from '@/shared/i18n';

  interface Props {
    checked: boolean;
    onChange: (translateXBody: boolean) => boolean | void | Promise<boolean | void>;
    onPermissionDenied?: (() => void) | undefined;
  }

  let { checked, onChange, onPermissionDenied }: Props = $props();

  const showXBody = xBodySupported();
  let xBodyDenied = $state(false);

  function handleChange(event: Event): void {
    const input = event.currentTarget as HTMLInputElement;
    xBodyDenied = false;
    void (async () => {
      // User gesture: resolveXBodyToggle must call permissions.request with no prior pause.
      const result = await resolveXBodyToggle(input.checked);
      input.checked = result.on;
      if (result.denied) {
        xBodyDenied = true;
        onPermissionDenied?.();
        return;
      }
      try {
        const saved = await onChange(result.on);
        if (saved === false) input.checked = checked;
      } catch {
        input.checked = checked;
      }
    })();
  }
</script>

{#if showXBody}
  <label class="check">
    <input type="checkbox" data-sakutto="x-body" {checked} onchange={handleChange} />
    <span>{t('xBodySetting')}</span>
  </label>
  {#if xBodyDenied && !checked}
    <p class="error" role="alert" data-sakutto="x-body-denied">
      {t('xBodyPermissionDenied')}
    </p>
  {/if}
  <p class="muted help">{t('xBodySettingHelp')}</p>
{/if}

<style>
  .check {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    color: var(--text);
    font-size: var(--x-body-label-size, 13px);
    font-weight: var(--x-body-label-weight, 400);
  }

  .help {
    color: var(--muted);
    font-size: var(--x-body-help-size, 11px);
    font-weight: 400;
    line-height: 1.5;
  }

  .error {
    margin: 0;
    color: var(--danger, #b91c1c);
    font-size: 12px;
  }
</style>
