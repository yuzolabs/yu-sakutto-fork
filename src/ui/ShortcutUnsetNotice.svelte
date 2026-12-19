<script lang="ts">
  import { t } from '@/shared/i18n';
  import type { ShortcutSnapshot } from '@/shared/messages';
  import { openShortcutEditor } from '@/shared/shortcut-editor';
  import { showShortcutUnsetNotice } from '@/shared/shortcuts';

  interface Props {
    snapshot: ShortcutSnapshot | null;
  }

  let { snapshot }: Props = $props();
  let openFailed = $state(false);
  let visible = $derived(showShortcutUnsetNotice(snapshot));

  async function openEditor(): Promise<void> {
    openFailed = !(await openShortcutEditor());
  }
</script>

{#if visible}
  <aside class="notice" data-sakutto="shortcut-unset-notice" role="status">
    <div class="notice-text">
      <span>{t('shortcutUnsetNotice')}</span>
      {#if openFailed}
        <span class="error" role="alert">{t('errorAction')}</span>
      {/if}
    </div>
    <button
      class="button secondary"
      type="button"
      data-sakutto="open-shortcut-settings"
      onclick={openEditor}
    >
      {t('shortcutOpenSettings')}
    </button>
  </aside>
{/if}

<style>
  .notice {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-2) var(--space-4);
    min-height: 48px;
    padding: 6px 20px;
    color: var(--opt-text, var(--text));
    font-size: 13px;
    line-height: 20px;
  }

  .notice-text {
    display: grid;
    gap: 2px;
  }
</style>
