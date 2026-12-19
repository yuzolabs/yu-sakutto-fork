import { browser } from 'wxt/browser';
import { hasAllSitesAccess } from '@/dom/all-sites';

export const allSitesAccess = $state<{ granted: boolean | null }>({ granted: null });

export async function refreshAllSitesAccess(): Promise<void> {
  allSitesAccess.granted = await hasAllSitesAccess();
}

export function trackAllSitesAccess(): () => void {
  void refreshAllSitesAccess();
  const onChanged = () => {
    void refreshAllSitesAccess();
  };
  browser.permissions.onAdded?.addListener(onChanged);
  browser.permissions.onRemoved?.addListener(onChanged);
  return () => {
    browser.permissions.onAdded?.removeListener(onChanged);
    browser.permissions.onRemoved?.removeListener(onChanged);
  };
}
