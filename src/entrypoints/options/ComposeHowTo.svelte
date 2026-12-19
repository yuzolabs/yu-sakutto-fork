<script lang="ts">
  import { t } from '@/shared/i18n';
  import ChevronRightIcon from '@lucide/svelte/icons/chevron-right';

  interface Props {
    uiLanguage: string;
  }

  let { uiLanguage }: Props = $props();

  let howTo = $state<HTMLDialogElement>();
  const howToVideo = $derived(
    `/help/compose-${uiLanguage.toLowerCase().startsWith('ja') ? 'ja' : 'en'}.webm`,
  );
</script>

<button class="link-row" type="button" onclick={() => howTo?.showModal()}>
  <span>{t('composeHowToWatch')}</span>
  <ChevronRightIcon class="link-row-icon" size={18} strokeWidth={1.75} />
</button>

<dialog
  class="options-dialog how-to"
  bind:this={howTo}
  aria-label={t('composeHowToWatch')}
  onclick={(event) => {
    if (event.target === howTo) howTo?.close();
  }}
>
  <video src={howToVideo} autoplay loop muted playsinline width="600" height="240"></video>
  <form class="dialog-actions" method="dialog">
    <button class="button secondary">{t('close')}</button>
  </form>
</dialog>

<style>
  .how-to {
    width: min(680px, calc(100vw - 32px));
  }

  .how-to video {
    display: block;
    width: 100%;
    height: auto;
    border-radius: var(--radius-sm);
  }
</style>
