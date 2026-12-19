import { browser } from 'wxt/browser';
import { resolveTwimgCaptionUrl } from './x';

export const TIMEDTEXT_MAX_ATTEMPTS = 3;
export const TIMEDTEXT_BACKOFF_MS = [1_000, 4_000] as const;
/** How long the page world waits for the player to publish timedtext proof-of-origin. */
export const TIMEDTEXT_PROOF_WAIT_MS = 1_000;

/**
 * YouTube marks caption URLs with `exp=xpe` and expects a proof-of-origin token
 * (`pot`, plus the player client's `c` / `cver`) on the GET. Without it the same
 * `/api/timedtext` request returns HTTP 200 with an empty body.
 */
export function timedtextNeedsProofOfOrigin(rawUrl: string): boolean {
  try {
    const url = new URL(rawUrl, 'https://www.youtube.com/');
    return url.searchParams.get('exp') === 'xpe' && !url.searchParams.get('pot');
  } catch {
    return false;
  }
}

/**
 * Caps empty timedtext GETs per video+track. DOM mutations must not fetch; retries
 * use exponential backoff and stop after {@link TIMEDTEXT_MAX_ATTEMPTS}.
 */
export class TimedtextFetchGuard {
  private readonly attempts = new Map<string, { count: number; nextAt: number }>();
  private readonly inflight = new Set<string>();

  allow(key: string, now: number): boolean {
    if (this.inflight.has(key)) return false;
    const state = this.attempts.get(key);
    if (!state) return true;
    if (state.count >= TIMEDTEXT_MAX_ATTEMPTS) return false;
    return now >= state.nextAt;
  }

  begin(key: string): boolean {
    if (this.inflight.has(key)) return false;
    this.inflight.add(key);
    return true;
  }

  succeed(key: string): void {
    this.inflight.delete(key);
    this.attempts.delete(key);
  }

  fail(key: string, now: number): void {
    this.inflight.delete(key);
    const count = (this.attempts.get(key)?.count ?? 0) + 1;
    const delayIndex = Math.min(count - 1, TIMEDTEXT_BACKOFF_MS.length - 1);
    const delay = TIMEDTEXT_BACKOFF_MS[delayIndex] ?? 4_000;
    this.attempts.set(key, {
      count,
      nextAt: count >= TIMEDTEXT_MAX_ATTEMPTS ? Number.POSITIVE_INFINITY : now + delay,
    });
  }

  reset(key?: string): void {
    if (key) {
      this.attempts.delete(key);
      this.inflight.delete(key);
      return;
    }
    this.attempts.clear();
    this.inflight.clear();
  }
}

/** Result of a page-world timedtext read, including whether proof-of-origin was available. */
export interface TimedtextFetchResult {
  /** Response body; empty when the token was missing, the GET failed, or the body was empty. */
  body: string;
  /** True when `pot` was available (or the URL did not need one), so a VTT retry is possible. */
  proof: boolean;
}

export function isTimedtextFetchResult(value: unknown): value is TimedtextFetchResult {
  if (value === null || typeof value !== 'object') return false;
  const result = value as { body?: unknown; proof?: unknown };
  return typeof result.body === 'string' && typeof result.proof === 'boolean';
}

/**
 * Same-origin GET of a caption URL the player already embedded on the page.
 * No body: this is not a request that carries page text to a server.
 *
 * Injected into the page world (`world: 'MAIN'`) so the GET is the watch tab's
 * origin. Isolated-world `fetch` is the extension origin and YouTube will not CORS it.
 *
 * A player-issued `exp=xpe` URL without `pot` is not fetched yet. The page world
 * watches performance entries and the player's fetch/XHR calls for the token, waits a
 * bounded time, then adds `pot` / `c` / `cver` before the GET. This function is
 * serialized by `scripting.executeScript`, so its helpers stay inside it; the wait
 * duration is an argument rather than a module constant for the same reason.
 *
 * With `withProof`, the return value also says whether the token was available. The
 * session needs that to distinguish "json3 had no cues" from "no token, so VTT would
 * also fail" before trying the VTT fallback.
 */
export async function pageFetchTimedtext(url: string): Promise<string>;
export async function pageFetchTimedtext(
  url: string,
  proofWaitMs: number,
  withProof: true,
): Promise<TimedtextFetchResult>;
export async function pageFetchTimedtext(
  url: string,
  proofWaitMs = 1_000,
  withProof = false,
): Promise<string | TimedtextFetchResult> {
  const page = globalThis as unknown as {
    location?: { href?: string };
    fetch?: typeof fetch;
    XMLHttpRequest?: { prototype?: { open?: (...args: unknown[]) => unknown } };
  };
  const proofNames = ['pot', 'c', 'cver'] as const;
  const proofLimit = 8;
  const stateKey = '__sakuttoTimedtextProofState';
  const state = ((page as unknown as Record<string, unknown>)[stateKey] ??= {}) as {
    hooked?: boolean;
    proofs?: Array<{ href: string; params: Array<[string, string]> }>;
  };
  const result = (body: string, proof: boolean): string | TimedtextFetchResult =>
    withProof ? { body, proof } : body;

  let target: URL;
  try {
    target = new URL(url, page.location?.href ?? 'https://www.youtube.com/');
  } catch {
    return result('', false);
  }

  const sameVideo = (candidate: URL): boolean => {
    const wanted = target.searchParams.get('v');
    const found = candidate.searchParams.get('v');
    return wanted === null || found === null || wanted === found;
  };

  const remember = (value: unknown): URLSearchParams | null => {
    try {
      const raw =
        typeof value === 'string'
          ? value
          : value instanceof URL
            ? value.href
            : value !== null && typeof value === 'object' && 'url' in value
              ? String((value as { url: unknown }).url)
              : '';
      if (!raw.includes('/api/timedtext')) return null;
      const candidate = new URL(raw, page.location?.href ?? 'https://www.youtube.com/');
      // Hooks outlive SPA navigation, so record every `pot` request on this origin.
      // Client hints are not proof by themselves. findProof filters the list by the
      // current target's video id at lookup time.
      if (candidate.origin !== target.origin || !candidate.searchParams.get('pot')) return null;
      const params: Array<[string, string]> = [];
      for (const name of proofNames) {
        const proof = candidate.searchParams.get(name);
        if (proof) params.push([name, proof]);
      }
      const proofs = (state.proofs ??= []);
      const existing = proofs.findIndex((entry) => entry.href === candidate.href);
      if (existing >= 0) proofs.splice(existing, 1);
      proofs.push({ href: candidate.href, params });
      if (proofs.length > proofLimit) proofs.splice(0, proofs.length - proofLimit);
      return new URLSearchParams(params);
    } catch {
      return null;
    }
  };

  const findProof = (): URLSearchParams | null => {
    try {
      const entries = performance.getEntriesByType('resource');
      for (let index = entries.length - 1; index >= 0; index -= 1) {
        const entry = entries[index];
        if (!entry || !sameVideo(new URL(entry.name, page.location?.href))) continue;
        const proof = remember(entry.name);
        if (proof) return proof;
      }
    } catch {
      // Resource timing is not available in every page context.
    }
    const proofs = state.proofs;
    if (!proofs) return null;
    for (let index = proofs.length - 1; index >= 0; index -= 1) {
      const entry = proofs[index];
      if (!entry || !sameVideo(new URL(entry.href, page.location?.href))) continue;
      return new URLSearchParams(entry.params);
    }
    return null;
  };

  const installHooks = (): void => {
    if (state.hooked) return;
    state.hooked = true;
    try {
      const originalFetch = page.fetch;
      if (typeof originalFetch === 'function') {
        const wrapped = function (this: unknown, ...args: unknown[]): unknown {
          remember(args[0]);
          return Reflect.apply(originalFetch, this, args);
        };
        page.fetch = wrapped as typeof fetch;
      }
    } catch {
      // Keep reading performance entries below even if the fetch patch fails.
    }
    try {
      const prototype = page.XMLHttpRequest?.prototype;
      const originalOpen = prototype?.open;
      if (prototype && typeof originalOpen === 'function') {
        const wrappedOpen = function (this: unknown, ...args: unknown[]): unknown {
          remember(args[1]);
          return Reflect.apply(originalOpen, this, args);
        };
        prototype.open = wrappedOpen;
      }
    } catch {
      // XMLHttpRequest is optional in workers and test documents.
    }
  };

  const needsProof = target.searchParams.get('exp') === 'xpe' && !target.searchParams.get('pot');
  if (needsProof) {
    let proof = findProof();
    if (!proof) {
      installHooks();
      const waitMs = Number.isFinite(proofWaitMs) && proofWaitMs >= 0 ? proofWaitMs : 1_000;
      const deadline = Date.now() + waitMs;
      while (!proof && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        proof = findProof();
      }
    }
    if (!proof) return result('', false);
    for (const [name, value] of proof) target.searchParams.set(name, value);
  }

  try {
    const urlToFetch = target.toString();
    const response = await fetch(urlToFetch, { credentials: 'same-origin' });
    if (!response.ok) return result('', true);
    return result(await response.text(), true);
  } catch {
    return result('', true);
  }
}

export function resolveCaptionFetchUrl(pageUrl: string, captionUrl: string): string | null {
  return (
    resolveSameOriginCaptionUrl(pageUrl, captionUrl) ?? resolveTwimgCaptionUrl(pageUrl, captionUrl)
  );
}

export function resolveSameOriginCaptionUrl(pageUrl: string, captionUrl: string): string | null {
  try {
    const page = new URL(pageUrl);
    if (page.protocol !== 'http:' && page.protocol !== 'https:') return null;
    const request = new URL(captionUrl, page);
    if (request.protocol !== page.protocol) return null;
    if (request.origin !== page.origin) return null;
    return request.toString();
  } catch {
    return null;
  }
}

export async function readTimedtext(url: string): Promise<TimedtextFetchResult> {
  const needsProof = timedtextNeedsProofOfOrigin(url);
  // A tokenless exp=xpe URL returns an empty 200 from every origin. Let the page
  // world wait for the player's proof-of-origin instead of spending attempts here.
  if (!needsProof) {
    try {
      const response = await fetch(url, { credentials: 'same-origin' });
      if (response.ok) {
        const body = await response.text();
        if (body.length > 0) return { body, proof: true };
      }
    } catch {
      // Isolated-world fetch is treated as the extension origin.
    }
  }
  try {
    const href = globalThis.location?.href;
    const absolute = href ? new URL(url, href).toString() : url;
    const response: unknown = await browser.runtime.sendMessage({
      type: 'captions:timedtext',
      url: absolute,
    });
    if (isTimedtextFetchResult(response)) return response;
    // Older page-world responses only carried the body. A non-empty body proves the
    // GET itself succeeded; otherwise fall back to whether this URL needed a token.
    if (typeof response === 'string') {
      return { body: response, proof: response.length > 0 || !needsProof };
    }
  } catch {
    // Fall through to the empty result below.
  }
  return { body: '', proof: false };
}
