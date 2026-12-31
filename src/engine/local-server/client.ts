import type { Settings } from '@/shared/settings';
import type { LocalServerConfig, LocalServerFetch } from '@sakutto/core/engine/local-server/client';
import {
  DEFAULT_LOCAL_SERVER_PARALLEL,
  DEFAULT_LOCAL_SERVER_TIMEOUT_MS,
  DEFAULT_LOCAL_SERVER_URL,
} from '@sakutto/core/engine/local-server/url';

export * from '@sakutto/core/engine/local-server/client';

/** A redirect would carry page text to an address the user did not configure. */
export const noRedirectFetch: LocalServerFetch = (input, init) =>
  fetch(input, { ...init, redirect: 'error' });

export function localServerConfigFromSettings(stored: Settings | null): LocalServerConfig {
  return {
    baseUrl: stored?.localServerUrl ?? DEFAULT_LOCAL_SERVER_URL,
    model: stored?.localServerModel ?? '',
    apiKey: stored?.localServerApiKey ?? '',
    timeoutMs: stored?.localServerTimeoutMs ?? DEFAULT_LOCAL_SERVER_TIMEOUT_MS,
    allowRemote: stored?.localServerAllowRemote === true,
    parallel: stored?.localServerParallel ?? DEFAULT_LOCAL_SERVER_PARALLEL,
  };
}
