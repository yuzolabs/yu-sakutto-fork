import { isRecord } from '@/shared/object';
import { isPlamoOnlyTarget } from '@/shared/languages';
import { parseTimedtextJson3, parseWebVtt, type CaptionCue } from './cues';
import { cleanHumanCaptionText } from './text-cleanup';

export interface YoutubeCaptionTrack {
  baseUrl: string;
  languageCode: string;
  name: string;
  asr: boolean;
  vssId?: string | undefined;
}

export const YOUTUBE_CAPTION_SEGMENT_SELECTOR = '.ytp-caption-segment';
export const YOUTUBE_CAPTION_WINDOW_SELECTOR = '.ytp-caption-window-container';

const YOUTUBE_PLAYER_SELECTOR = '#movie_player, #shorts-player, .html5-video-player';
const YOUTUBE_AD_CLASSES = ['ad-showing', 'ad-interrupting'] as const;

/**
 * YouTube plays ads inside the same player (and often the same <video>) as the
 * main video, marking the player with `ad-showing` / `ad-interrupting` while the
 * ad owns the playhead. Main-video cues must not be read or painted then.
 */
export function isYouTubeAdPlaying(doc: Document): boolean {
  for (const player of doc.querySelectorAll(YOUTUBE_PLAYER_SELECTOR)) {
    if (YOUTUBE_AD_CLASSES.some((name) => player.classList.contains(name))) return true;
  }
  return false;
}

const YOUTUBE_HOSTS = new Set([
  'youtube.com',
  'm.youtube.com',
  'music.youtube.com',
  'youtube-nocookie.com',
  'youtu.be',
]);

export function isYouTubeHost(host: string): boolean {
  const normalized = host.replace(/^www\./, '').toLowerCase();
  if (YOUTUBE_HOSTS.has(normalized)) return true;
  return normalized.endsWith('.youtube.com') || normalized.endsWith('.youtube-nocookie.com');
}

export function isYouTubeLivePlayer(value: unknown): boolean {
  if (!isRecord(value)) return false;
  const details = value.videoDetails;
  if (isRecord(details) && details.isLive === true) return true;
  const micro = value.microformat;
  if (isRecord(micro) && isRecord(micro.playerMicroformatRenderer)) {
    const live = micro.playerMicroformatRenderer.liveBroadcastDetails;
    if (isRecord(live) && live.isLiveNow === true) return true;
  }
  return false;
}

export function isYouTubeLiveDocument(doc: Document): boolean {
  if (isYouTubeLivePlayer(playerResponseFromDocument(doc))) return true;
  const href = doc.defaultView?.location.href ?? '';
  try {
    const parsed = new URL(href);
    const parts = parsed.pathname.split('/').filter((part) => part.length > 0);
    if (parts[0] === 'live') return true;
  } catch {
    // Invalid href.
  }
  return Boolean(
    doc.querySelector('#movie_player.ytp-live, .html5-video-player.ytp-live, .ytp-live'),
  );
}

export function videoIdFromPlayerResponse(value: unknown): string | null {
  if (!isRecord(value)) return null;
  const details = value.videoDetails;
  if (isRecord(details) && typeof details.videoId === 'string' && details.videoId.length > 0) {
    return details.videoId;
  }
  return null;
}

/** Ignore a player JSON blob that belongs to a different watch URL. */
export function playerResponseForPage(doc: Document, value: unknown): unknown | null {
  if (value == null) return null;
  const wanted = youtubeVideoId(doc.defaultView?.location.href ?? '');
  if (!wanted) return value;
  const id = videoIdFromPlayerResponse(value);
  if (id && id !== wanted) return null;
  return value;
}

export function youtubeVideoId(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  const host = parsed.hostname.replace(/^www\./, '').toLowerCase();
  if (host === 'youtu.be') {
    const id = parsed.pathname.split('/').filter((part) => part.length > 0)[0];
    return id && id.length > 0 ? id : null;
  }
  const queryId = parsed.searchParams.get('v');
  if (queryId && queryId.length > 0) return queryId;
  const parts = parsed.pathname.split('/').filter((part) => part.length > 0);
  if (parts[0] === 'embed' || parts[0] === 'shorts' || parts[0] === 'live') {
    return parts[1] && parts[1].length > 0 ? parts[1] : null;
  }
  return null;
}

/**
 * Replaces or sets `fmt` on a timedtext URL. Appending a second `fmt` leaves the original
 * (often `srv3`) in place and YouTube then returns XML instead of JSON or VTT.
 */
export function withTimedtextFormat(baseUrl: string, fmt: 'json3' | 'vtt'): string {
  const absolute = /^[a-z][a-z0-9+.-]*:/iu.test(baseUrl);
  const url = new URL(baseUrl, 'https://www.youtube.com/');
  url.searchParams.set('fmt', fmt);
  // YouTube auto-translate (`tlang`) is the player's overlay, not the spoken ASR line.
  url.searchParams.delete('tlang');
  if (absolute) return url.toString();
  return `${url.pathname}${url.search}${url.hash}`;
}

export function captionTracksFromPlayerResponse(value: unknown): YoutubeCaptionTrack[] {
  if (!isRecord(value)) return [];
  const captions = value.captions;
  if (!isRecord(captions)) return [];
  const renderer = captions.playerCaptionsTracklistRenderer;
  if (!isRecord(renderer) || !Array.isArray(renderer.captionTracks)) return [];

  const tracks: YoutubeCaptionTrack[] = [];
  for (const entry of renderer.captionTracks) {
    if (!isRecord(entry) || typeof entry.baseUrl !== 'string' || entry.baseUrl.length === 0) {
      continue;
    }
    const languageCode = typeof entry.languageCode === 'string' ? entry.languageCode : '';
    tracks.push({
      baseUrl: entry.baseUrl,
      languageCode,
      name: captionName(entry.name),
      asr: entry.kind === 'asr',
      ...(typeof entry.vssId === 'string' ? { vssId: entry.vssId } : {}),
    });
  }
  return tracks;
}

function captionName(value: unknown): string {
  if (typeof value === 'string') return value;
  if (!isRecord(value)) return '';
  if (typeof value.simpleText === 'string') return value.simpleText;
  if (Array.isArray(value.runs)) {
    return value.runs
      .map((run) => (isRecord(run) && typeof run.text === 'string' ? run.text : ''))
      .join('');
  }
  return '';
}

/**
 * Spoken / original caption language from the player, not the first translated track.
 * Audio-track id (`en.0`) and `defaultAudioLanguage` beat captionTracks list order
 * (translated-track lists often start at Afrikaans).
 */
export function spokenLanguageFromPlayerResponse(value: unknown): string | null {
  if (!isRecord(value)) return null;
  const details = value.videoDetails;
  if (isRecord(details) && typeof details.defaultAudioLanguage === 'string') {
    const prefix = targetPrefix(details.defaultAudioLanguage);
    if (prefix.length > 0) return prefix;
  }

  const captions = value.captions;
  if (!isRecord(captions)) return null;
  const renderer = captions.playerCaptionsTracklistRenderer;
  if (!isRecord(renderer)) return null;

  const audioTracks = Array.isArray(renderer.audioTracks) ? renderer.audioTracks : [];
  const defaultIndex =
    typeof renderer.defaultAudioTrackIndex === 'number' ? renderer.defaultAudioTrackIndex : 0;
  const audio = isRecord(audioTracks[defaultIndex])
    ? audioTracks[defaultIndex]
    : isRecord(audioTracks[0])
      ? audioTracks[0]
      : null;
  if (audio) {
    if (typeof audio.audioTrackId === 'string') {
      const prefix = targetPrefix(audio.audioTrackId.split('.')[0] ?? '');
      if (prefix.length > 0) return prefix;
    }
    if (typeof audio.defaultCaptionTrackIndex === 'number') {
      const tracks = captionTracksFromPlayerResponse(value);
      const track = tracks[audio.defaultCaptionTrackIndex];
      const prefix = track ? targetPrefix(track.languageCode) : '';
      if (prefix.length > 0) return prefix;
    }
  }
  return null;
}

function languageMatches(track: YoutubeCaptionTrack, language: string): boolean {
  const prefix = captionLanguagePrefix(language);
  if (prefix.length === 0) return false;
  return (
    captionLanguagePrefix(track.languageCode) === prefix ||
    captionLanguagePrefix(track.vssId) === prefix
  );
}

/**
 * Prefer a human-authored track in the spoken language, then spoken ASR (so ja→en uses
 * `a.ja` instead of an English manual CC), then English manual, then English ASR.
 * Never the first translated track in the list.
 */
export function selectCaptionTrack(
  tracks: readonly YoutubeCaptionTrack[],
  _targetLanguage: string,
  spokenLanguage?: string | null,
): YoutubeCaptionTrack | null {
  if (tracks.length === 0) return null;
  const spoken = spokenLanguage ? targetPrefix(spokenLanguage) : '';
  const pick = (
    predicate: (track: YoutubeCaptionTrack) => boolean,
  ): YoutubeCaptionTrack | undefined => tracks.find(predicate);

  const manuals = tracks.filter((track) => !track.asr);
  return (
    (spoken.length > 0
      ? pick((track) => !track.asr && languageMatches(track, spoken))
      : undefined) ??
    (spoken.length > 0
      ? pick((track) => track.asr && languageMatches(track, spoken))
      : undefined) ??
    pick((track) => !track.asr && languageMatches(track, 'en')) ??
    pick((track) => track.asr && languageMatches(track, 'en')) ??
    pick((track) => track.asr) ??
    (manuals.length === 1 ? manuals[0] : null) ??
    null
  );
}

/** Live streams usually only have a rolling ASR track. */
export function selectLiveCaptionTrack(
  tracks: readonly YoutubeCaptionTrack[],
  targetLanguage: string,
  spokenLanguage?: string | null,
): YoutubeCaptionTrack | null {
  if (tracks.length === 0) return null;
  const spoken = spokenLanguage ? targetPrefix(spokenLanguage) : '';
  return (
    (spoken.length > 0
      ? tracks.find((track) => track.asr && languageMatches(track, spoken))
      : undefined) ??
    tracks.find((track) => track.asr) ??
    selectCaptionTrack(tracks, targetLanguage, spokenLanguage)
  );
}

function targetPrefix(targetLanguage: string): string {
  return captionLanguagePrefix(targetLanguage);
}

export function extractJsonObject(source: string): string | null {
  const start = source.indexOf('{');
  if (start === -1) return null;
  let depth = 0;
  let inString = false;
  let escape = false;
  for (let index = start; index < source.length; index += 1) {
    const character = source[index] ?? '';
    if (inString) {
      if (escape) {
        escape = false;
        continue;
      }
      if (character === '\\') {
        escape = true;
        continue;
      }
      if (character === '"') inString = false;
      continue;
    }
    if (character === '"') {
      inString = true;
      continue;
    }
    if (character === '{') depth += 1;
    else if (character === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, index + 1);
    }
  }
  return null;
}

export function parsePlayerResponseScript(source: string): unknown | null {
  const marker = source.indexOf('ytInitialPlayerResponse');
  if (marker === -1) return null;
  const equals = source.indexOf('=', marker);
  if (equals === -1 || equals > marker + 40) return null;
  const json = extractJsonObject(source.slice(equals + 1));
  if (!json) return null;
  try {
    return JSON.parse(json) as unknown;
  } catch {
    return null;
  }
}

/**
 * Reads `ytInitialPlayerResponse` from script tags in the isolated world. The page's
 * own `window.ytInitialPlayerResponse` is not visible there, and it also goes stale on
 * SPA navigation, so the script text is the source of truth.
 */
export function playerResponseFromDocument(doc: Document): unknown | null {
  const wanted = youtubeVideoId(doc.defaultView?.location.href ?? '');
  const found: unknown[] = [];
  for (const script of doc.querySelectorAll('script')) {
    const source = script.textContent ?? '';
    if (!source.includes('ytInitialPlayerResponse')) continue;
    const parsed = parsePlayerResponseScript(source);
    if (parsed) found.push(parsed);
  }
  if (wanted) {
    const match = found.find((entry) => videoIdFromPlayerResponse(entry) === wanted);
    return match ?? null;
  }
  return found.at(-1) ?? null;
}

const CAPTION_HOST_TAG = 'sakutto-captions';

export interface YoutubeCaptionDomOptions {
  targetLanguage?: string | undefined;
  spokenLanguage?: string | undefined;
}

/**
 * YouTube can paint more than one caption window: the spoken/ASR line and an
 * auto-translate line (often the target language). Joining every
 * `.ytp-caption-segment` mixed those together, so Japanese leaked into the English
 * source and was sent to the model. Read one source window, never our overlay, and
 * drop target-language script.
 */
export function readYoutubeCaptionDom(
  root: ParentNode,
  options: YoutubeCaptionDomOptions = {},
): string {
  const windows = captionDomWindows(root);
  const spoken = languagePrefix(options.spokenLanguage);
  const target = captionTargetPrefix(options.targetLanguage);
  const candidates = windows
    .map((window) => ({
      lang: languagePrefix(window.getAttribute('lang')),
      text: captionWindowText(window),
    }))
    .filter((entry) => entry.text.length > 0);

  const preferred =
    (spoken.length > 0
      ? candidates.find((entry) => entry.lang === spoken && entry.lang !== target)
      : undefined) ??
    candidates.find((entry) => {
      if (entry.lang.length > 0 && entry.lang === target) return false;
      return !captionTextIsTargetLanguage(entry.text, target);
    }) ??
    candidates.find((entry) => stripTargetLanguageFromCaption(entry.text, target).length > 0);

  if (!preferred) return '';
  const source = stripTargetLanguageFromCaption(preferred.text, target);
  return captionTextIsTargetLanguage(source, target) ? '' : source;
}

function captionDomWindows(root: ParentNode): Element[] {
  const elements =
    'querySelectorAll' in root
      ? [...root.querySelectorAll(`${YOUTUBE_CAPTION_WINDOW_SELECTOR} .caption-window`)]
      : [];
  const windows = elements.filter((node) => !node.closest(CAPTION_HOST_TAG));
  if (windows.length > 0) return windows;
  const container =
    'querySelector' in root ? root.querySelector(YOUTUBE_CAPTION_WINDOW_SELECTOR) : null;
  if (container instanceof Element && !container.closest(CAPTION_HOST_TAG)) return [container];
  return [];
}

interface CaptionWindowSnapshot {
  segments: Element[];
  texts: string[];
  join: boolean;
}

const captionWindowSnapshots = new WeakMap<Element, CaptionWindowSnapshot>();

function sameCaptionTexts(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((text, index) => text === right[index]);
}

/** Roll-up grows the text already on screen; a pop-on cue replaces every line. */
function continuesCaptionText(previous: readonly string[], current: readonly string[]): boolean {
  if (previous.length === 0 || current.length === 0) return false;
  const before = previous.join(' ');
  const after = current.join(' ');
  if (after.startsWith(before) && after.length > before.length) return true;
  // Roll-up scrolls completed lines off the top: the retained suffix continues.
  for (let count = Math.min(previous.length, current.length) - 1; count >= 1; count -= 1) {
    const suffix = previous.slice(-count).join(' ');
    if (after.startsWith(suffix) && after.length > suffix.length) return true;
  }
  return false;
}

function captionWindowText(window: Element): string {
  const segments = [...window.querySelectorAll(YOUTUBE_CAPTION_SEGMENT_SELECTOR)].filter(
    (segment) => !segment.closest(CAPTION_HOST_TAG),
  );
  if (segments.length === 0 && window.matches(YOUTUBE_CAPTION_SEGMENT_SELECTOR)) {
    return normalizeDomCaption(window.textContent ?? '');
  }
  const texts = segments
    .map((segment) => normalizeDomCaption(segment.textContent ?? ''))
    .filter((text) => text.length > 0);
  const current = texts.at(-1) ?? '';
  const previous = captionWindowSnapshots.get(window);
  const previousNodes = new Set(previous?.segments ?? []);
  const currentNodes = new Set(segments);
  const appended = segments.some((segment) => !previousNodes.has(segment));
  const removed = (previous?.segments ?? []).some((segment) => !currentNodes.has(segment));

  const nodesChanged = appended || removed;
  const sameText = previous !== undefined && sameCaptionTexts(previous.texts, texts);
  const rollUp = previous !== undefined && continuesCaptionText(previous.texts, texts);

  // A cue appearing from an empty window is simultaneous pop-on. Roll-up grows
  // the same text one fragment at a time, while a new pop-on cue replaces every
  // line. YouTube may recreate the segment nodes for either, so node identity
  // alone must not drop the first line of a multi-line pop-on cue.
  const join =
    previous === undefined
      ? texts.length > 1
      : previous.texts.length === 0
        ? !nodesChanged
        : !nodesChanged || sameText
          ? previous.join
          : rollUp
            ? false
            : texts.length > 1;
  captionWindowSnapshots.set(window, { segments, texts, join });
  return join ? texts.join(' ') : current;
}

function normalizeDomCaption(value: string): string {
  // Do not strip maintainer-looking words here: the ASR session applies its own
  // cleanup once it knows the selected track is auto-generated.
  return cleanHumanCaptionText(value.replace(/\s+/g, ' ').trim());
}

function languagePrefix(value: string | null | undefined): string {
  return captionLanguagePrefix(value);
}

/**
 * The target prefix used to filter caption windows and tracks. A PLaMo-only style such as
 * ja-easy is not a language a caption can already be in, so it must not exclude Japanese.
 */
function captionTargetPrefix(targetLanguage: string | null | undefined): string {
  return targetLanguage && isPlamoOnlyTarget(targetLanguage) ? '' : languagePrefix(targetLanguage);
}

/**
 * Spoken/ASR language from a YouTube `languageCode` or `vssId` (`ja`, `a.ja`, `.ja`).
 * `a.ja` must not be treated as a different language from `ja`.
 */
export function captionLanguagePrefix(value: string | null | undefined): string {
  let lower = value?.trim().toLowerCase() ?? '';
  if (lower.length === 0) return '';
  if (lower.startsWith('a.')) lower = lower.slice(2);
  else if (lower.startsWith('.')) lower = lower.slice(1);
  if (lower.startsWith('zh-hant') || lower.startsWith('zh-hans')) return 'zh';
  return lower.split(/[-_.]/u)[0] ?? '';
}

/**
 * True when the caption *source* is already the target language. A known English
 * track must not be treated as Japanese just because an auto-translate window is
 * on screen (that leak is stripped separately). Unknown-language text may use
 * script detection.
 */
export function captionSourceIsTargetLanguage(
  sourceLanguage: string | undefined,
  text: string | undefined,
  targetLanguage: string,
): boolean {
  // Easy Japanese is never the language a caption track is already in.
  if (isPlamoOnlyTarget(targetLanguage)) return false;
  const source = captionLanguagePrefix(sourceLanguage);
  const target = captionTargetPrefix(targetLanguage);
  if (source.length > 0 && target.length > 0) return source === target;
  if (!text) return false;
  return captionTextIsTargetLanguage(text, targetLanguage);
}

/** Raw native YouTube caption text, including auto-translate windows. Overlay never included. */
export function peekYoutubeCaptionDom(root: ParentNode): string {
  if (!('querySelector' in root)) return '';
  const container = root.querySelector(YOUTUBE_CAPTION_WINDOW_SELECTOR);
  if (!(container instanceof Element) || container.closest(CAPTION_HOST_TAG)) return '';
  return normalizeDomCaption(container.textContent ?? '');
}

export function captionTextIsTargetLanguage(text: string, targetLanguage: string): boolean {
  const script = targetScript(targetLanguage);
  if (!script) return false;
  let latin = 0;
  let target = 0;
  for (const character of text) {
    const code = character.codePointAt(0) ?? 0;
    if ((code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a)) latin += 1;
    else if (script(character)) target += 1;
  }
  if (target < 2) return false;
  if (latin === 0) return true;
  return target >= latin;
}

/**
 * Cut a mixed caption at the first target-script run so an auto-translate window
 * glued onto English (`…businesses, では、なぜ…`) cannot be re-translated.
 */
export function stripTargetLanguageFromCaption(text: string, targetLanguage: string): string {
  const script = targetScript(targetLanguage);
  if (!script) return normalizeDomCaption(text);
  const characters = [...text];
  let cut = -1;
  for (let index = 0; index < characters.length; index += 1) {
    if (script(characters[index] ?? '')) {
      cut = index;
      break;
    }
  }
  if (cut <= 0) {
    return captionTextIsTargetLanguage(text, targetLanguage) ? '' : normalizeDomCaption(text);
  }
  return normalizeDomCaption(characters.slice(0, cut).join(''));
}

function targetScript(targetLanguage: string): ((character: string) => boolean) | null {
  // A ja-easy target must not strip Japanese text; it is the source, not the output style.
  if (isPlamoOnlyTarget(targetLanguage)) return null;
  const prefix = captionTargetPrefix(targetLanguage);
  if (prefix === 'ja') {
    return (character) => {
      const code = character.codePointAt(0) ?? 0;
      return (
        (code >= 0x3040 && code <= 0x30ff) ||
        (code >= 0x31f0 && code <= 0x31ff) ||
        (code >= 0x4e00 && code <= 0x9fff)
      );
    };
  }
  if (prefix === 'ko') {
    return (character) => {
      const code = character.codePointAt(0) ?? 0;
      return code >= 0xac00 && code <= 0xd7af;
    };
  }
  if (prefix === 'zh') {
    return (character) => {
      const code = character.codePointAt(0) ?? 0;
      return code >= 0x4e00 && code <= 0x9fff;
    };
  }
  if (prefix === 'ru') {
    return (character) => {
      const code = character.codePointAt(0) ?? 0;
      return code >= 0x0400 && code <= 0x04ff;
    };
  }
  if (prefix === 'ar') {
    return (character) => {
      const code = character.codePointAt(0) ?? 0;
      return code >= 0x0600 && code <= 0x06ff;
    };
  }
  return null;
}

/**
 * MAIN-world only. Reads the player's live `getPlayerResponse()` (often includes `pot=`
 * on caption `baseUrl`) then `window.ytInitialPlayerResponse`. No InnerTube POST.
 */
export function pageReadPlayerResponse(): unknown {
  try {
    const isShorts = window.location.pathname.startsWith('/shorts/');
    const ids = isShorts ? ['shorts-player', 'movie_player'] : ['movie_player', 'shorts-player'];
    for (const id of ids) {
      const player = document.getElementById(id) as {
        getPlayerResponse?: () => unknown;
      } | null;
      const read = player?.getPlayerResponse;
      if (typeof read === 'function') {
        const value = read.call(player);
        if (value && typeof value === 'object') return value;
      }
    }
  } catch {
    // Player API is not always present.
  }
  try {
    const value = (window as unknown as { ytInitialPlayerResponse?: unknown })
      .ytInitialPlayerResponse;
    if (value && typeof value === 'object') return value;
  } catch {
    // Isolated-world tests have no page player.
  }
  return null;
}

export function nativeCaptionFontPx(doc: Document): number | undefined {
  const segment = doc.querySelector(YOUTUBE_CAPTION_SEGMENT_SELECTOR);
  if (!(segment instanceof Element)) return undefined;
  const view = doc.defaultView;
  const size = Number.parseFloat(view?.getComputedStyle(segment).fontSize ?? '');
  return Number.isFinite(size) && size >= 22 ? size : undefined;
}

export function parseTimedtextPayload(
  body: string,
  fmt: 'json3' | 'vtt',
  language?: string,
  asr = false,
): CaptionCue[] {
  const trimmed = body.trim();
  if (trimmed.length === 0) return [];
  if (fmt === 'vtt' || trimmed.startsWith('WEBVTT')) return parseWebVtt(trimmed, language, asr);
  try {
    return parseTimedtextJson3(JSON.parse(trimmed) as unknown, language, asr);
  } catch {
    if (trimmed.startsWith('WEBVTT')) return parseWebVtt(trimmed, language, asr);
    return [];
  }
}
