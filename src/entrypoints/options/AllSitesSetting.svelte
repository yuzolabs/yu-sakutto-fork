<script lang="ts">
  import { onMount } from 'svelte';
  import { t } from '@/shared/i18n';
  import { allSitesAccess, trackAllSitesAccess } from './all-sites-access.svelte';
  import {
    requestAllSitesAccess,
    revokeAllSitesAccess,
    syncAllSitesContentScripts,
  } from '@/dom/all-sites';

  interface Props {
    onPermissionDenied?: () => void;
  }

  let { onPermissionDenied }: Props = $props();

  let allSitesDenied = $state(false);

  function setAllSites(event: Event): void {
    const input = event.currentTarget as HTMLInputElement;
    allSitesDenied = false;
    void (async () => {
      // User gesture: requestAllSitesAccess must call permissions.request with no prior pause.
      if (input.checked) {
        const granted = await requestAllSitesAccess();
        if (!granted) {
          input.checked = false;
          allSitesAccess.granted = false;
          allSitesDenied = true;
          onPermissionDenied?.();
          return;
        }
        // The control stands for working all-sites access: report it on only once the
        // registration for future pages has actually completed.
        await syncAllSitesContentScripts();
        allSitesAccess.granted = true;
        return;
      }
      // Removes only the two broad origins; site, mail, caption, and local-server origins stay.
      await revokeAllSitesAccess();
      await syncAllSitesContentScripts();
      allSitesAccess.granted = false;
    })();
  }

  onMount(trackAllSitesAccess);
</script>

<div class="setting" id="all-sites">
  <label class="setting-text" for="all-sites-switch">
    <span class="setting-label">{t('allSitesSetting')}</span>
    <span class="setting-desc">{t('allSitesSettingHelp')}</span>
  </label>
  <input
    id="all-sites-switch"
    class="switch"
    type="checkbox"
    role="switch"
    data-sakutto="all-sites"
    checked={allSitesAccess.granted === true}
    onchange={setAllSites}
  />
  {#if allSitesDenied}
    <p class="setting-error" role="alert" data-sakutto="all-sites-denied">
      {t('allSitesPermissionDenied')}
    </p>
  {/if}
</div>
