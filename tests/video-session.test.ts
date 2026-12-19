// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PageEngine } from '@/dom/session';
import { fakeTranslateText } from '@/dom/fake-engine';
import {
  CAPTION_HOLD_MAX_MS,
  VideoCaptionSession,
  X_EMPTY_TRACK_MAX_ATTEMPTS,
  X_EMPTY_TRACK_POLL_MS,
  YOUTUBE_EMPTY_TRACK_MAX_ATTEMPTS,
} from '@/captions/session';
import { CAPTION_FONT_MIN_PX } from '@/captions/overlay';
import {
  CAPTION_LIVE_PRIORITY,
  CAPTION_PLAYHEAD_PRIORITY,
  CAPTION_PREFETCH_PRIORITY,
} from '@/captions/engine';

const labels = {
  label: 'Translated captions',
  pending: 'Translating caption…',
  showOriginal: 'Show original caption',
  hideOriginal: 'Hide original caption',
};

const engine: PageEngine = {
  async *translate(segments, options) {
    for (const segment of segments) {
      yield {
        id: segment.id,
        final: fakeTranslateText(segment.text, options.tgt),
        engine: 'plamo',
      };
    }
  },
};

const TIMEDTEXT = {
  events: [
    {
      tStartMs: 0,
      dDurationMs: 4000,
      segs: [{ utf8: 'The station opens at dawn.' }],
    },
  ],
};

const JA_TIMEDTEXT = {
  events: [
    {
      tStartMs: 0,
      dDurationMs: 4000,
      segs: [{ utf8: '駅は夜明けに開きます。' }],
    },
  ],
};

describe('video caption session', () => {
  afterEach(() => {
    vi.useRealTimers();
    Reflect.deleteProperty(window.navigator, 'brave');
    document.documentElement.removeAttribute('data-sakutto-captions');
    document.documentElement.innerHTML = '<head></head><body></body>';
    window.localStorage.removeItem('sakuttoCaptionDebug');
  });

  it('prefetches a YouTube-style timedtext track and paints the overlay', async () => {
    document.body.innerHTML = `
      <div id="movie_player">
        <video id="player" class="html5-main-video"></video>
      </div>
      <script>
        var ytInitialPlayerResponse = {
          "captions": {
            "playerCaptionsTracklistRenderer": {
              "captionTracks": [{
                "baseUrl": "/youtube-timedtext.json",
                "languageCode": "en",
                "name": { "simpleText": "English" }
              }]
            }
          }
        };
      </script>
    `;
    const video = document.querySelector('video');
    if (video) video.currentTime = 0.4;

    const session = new VideoCaptionSession(document, {
      engine,
      labels,
      preferences: {
        enabled: true,
        targetLanguage: 'ja',
        form: 'polite',
        display: 'bilingual',
        tier: 'g',
      },
      readTrack: async () => JSON.stringify(TIMEDTEXT),
    });
    session.start();
    await vi.waitFor(() => {
      expect(document.querySelector('sakutto-captions')?.getAttribute('data-sakutto-caption')).toBe(
        fakeTranslateText('The station opens at dawn.', 'ja'),
      );
    });
    expect(document.querySelector('sakutto-captions')?.getAttribute('data-sakutto-original')).toBe(
      'The station opens at dawn.',
    );
    session.setPreferences({
      enabled: false,
      targetLanguage: 'ja',
      form: 'polite',
      display: 'bilingual',
      tier: 'g',
    });
    expect(document.querySelector('sakutto-captions')).toBeNull();
    session.stop();
  });

  it('hides main-video captions while a YouTube ad plays and resumes plain json3 at main time', async () => {
    document.body.innerHTML = `
      <div id="movie_player" class="html5-video-player">
        <video id="player" class="html5-main-video"></video>
      </div>
      <script>
        var ytInitialPlayerResponse = {
          "captions": {
            "playerCaptionsTracklistRenderer": {
              "captionTracks": [{
                "baseUrl": "/youtube-timedtext.json",
                "languageCode": "en",
                "name": { "simpleText": "English" }
              }]
            }
          }
        };
      </script>
    `;
    const timedtext = {
      events: [
        { tStartMs: 0, dDurationMs: 2000, segs: [{ utf8: 'The station opens at dawn.' }] },
        { tStartMs: 4000, dDurationMs: 2000, segs: [{ utf8: 'A red train waits.' }] },
        { tStartMs: 8000, dDurationMs: 2000, segs: [{ utf8: 'The north window sells tickets.' }] },
        { tStartMs: 12000, dDurationMs: 2000, segs: [{ utf8: 'The last train departs.' }] },
      ],
    };
    const video = document.querySelector('video') as HTMLVideoElement;
    stubMedia(video, { paused: false, width: 640, height: 360, currentTime: 0.4, duration: 20 });
    const requests: string[] = [];
    const counted: PageEngine = {
      async *translate(segments, options) {
        for (const segment of segments) {
          requests.push(segment.text);
          yield {
            id: segment.id,
            final: fakeTranslateText(segment.text, options.tgt),
            engine: 'plamo',
          };
        }
      },
    };
    const session = new VideoCaptionSession(document, {
      engine: counted,
      labels,
      preferences: {
        enabled: true,
        targetLanguage: 'ja',
        form: 'polite',
        display: 'bilingual',
        tier: 'c1',
      },
      readTrack: async () => JSON.stringify(timedtext),
    });
    session.start();
    const host = document.querySelector('sakutto-captions') as HTMLElement | null;
    await vi.waitFor(() => {
      expect(host?.getAttribute('data-sakutto-caption')).toBe(
        fakeTranslateText('The station opens at dawn.', 'ja'),
      );
    });
    const loaded = (session as unknown as { loaded: { source?: string } | null }).loaded;
    expect(loaded?.source).toBe('cue-list');

    const player = document.getElementById('movie_player') as HTMLElement;
    player.classList.add('ad-showing');
    // The ad owns the playhead, so this lands inside a later main-video cue.
    video.currentTime = 12.4;
    video.dispatchEvent(new Event('timeupdate', { bubbles: true }));
    window.dispatchEvent(new Event('timeupdate', { bubbles: true }));
    await vi.waitFor(() => {
      expect(host?.hidden).toBe(true);
    });
    expect(host?.hasAttribute('data-sakutto-caption')).toBe(false);
    expect(document.documentElement.getAttribute('data-sakutto-captions')).toBe('waiting');
    const requestsDuringAd = requests.length;
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(host?.hidden).toBe(true);
    expect(requests).not.toContain('The last train departs.');
    expect(requests.length).toBe(requestsDuringAd);

    player.classList.remove('ad-showing');
    // Back at the main-video playhead, the ad-time cue must not linger.
    video.currentTime = 0.4;
    video.dispatchEvent(new Event('timeupdate', { bubbles: true }));
    window.dispatchEvent(new Event('timeupdate', { bubbles: true }));
    await vi.waitFor(() => {
      expect(host?.hidden).toBe(false);
      expect(host?.getAttribute('data-sakutto-caption')).toBe(
        fakeTranslateText('The station opens at dawn.', 'ja'),
      );
    });

    // Advancing the main video selects its own cue, not the ad's playhead.
    video.currentTime = 12.4;
    video.dispatchEvent(new Event('timeupdate', { bubbles: true }));
    window.dispatchEvent(new Event('timeupdate', { bubbles: true }));
    await vi.waitFor(() => {
      expect(host?.getAttribute('data-sakutto-caption')).toBe(
        fakeTranslateText('The last train departs.', 'ja'),
      );
    });
    expect(requests).toContain('The last train departs.');
    session.stop();
  });

  it('resumes ASR json3 prefetch after a YouTube ad at the main playhead', async () => {
    const lines = Array.from(
      { length: 40 },
      (_, index) =>
        `ASR line ${String.fromCharCode(65 + Math.floor(index / 26))}${String.fromCharCode(
          65 + (index % 26),
        )} speaks here today.`,
    );
    document.body.innerHTML = `
      <div id="movie_player" class="html5-video-player">
        <video id="player" class="html5-main-video"></video>
      </div>
      <script>
        var ytInitialPlayerResponse = {
          "captions": {
            "playerCaptionsTracklistRenderer": {
              "captionTracks": [{
                "baseUrl": "/youtube-timedtext.json",
                "languageCode": "en",
                "name": { "simpleText": "English" },
                "kind": "asr"
              }]
            }
          }
        };
      </script>
    `;
    const video = document.querySelector('video') as HTMLVideoElement;
    stubMedia(video, { paused: false, width: 640, height: 360, currentTime: 0.4, duration: 200 });
    const events = lines.map((text, index) => ({
      tStartMs: index * 4_000,
      dDurationMs: 2_000,
      segs: [{ utf8: text, tOffsetMs: 0 }],
    }));
    const requests: string[] = [];
    const counted: PageEngine = {
      async *translate(segments, options) {
        for (const segment of segments) {
          requests.push(segment.text);
          yield {
            id: segment.id,
            final: fakeTranslateText(segment.text, options.tgt),
            engine: 'plamo',
          };
        }
      },
    };
    const session = new VideoCaptionSession(document, {
      engine: counted,
      labels,
      preferences: {
        enabled: true,
        targetLanguage: 'ja',
        form: 'polite',
        display: 'bilingual',
        tier: 'c1',
      },
      readTrack: async () => JSON.stringify({ events }),
    });
    session.start();
    const host = document.querySelector('sakutto-captions') as HTMLElement | null;
    await vi.waitFor(() => {
      expect(host?.getAttribute('data-sakutto-caption')).toBe(
        fakeTranslateText(lines[0] ?? '', 'ja'),
      );
    });
    const loaded = (session as unknown as { loaded: { source?: string } | null }).loaded;
    expect(loaded?.source).toBe('vod-json3');
    const firstLine = lines[0] ?? '';
    const firstLineRequests = requests.filter((text) => text === firstLine).length;
    expect(firstLineRequests).toBeGreaterThan(0);

    const player = document.getElementById('movie_player') as HTMLElement;
    player.classList.add('ad-showing');
    // The ad owns the playhead; this is far beyond the main-video prefetch window.
    video.currentTime = 99.4;
    video.dispatchEvent(new Event('timeupdate', { bubbles: true }));
    window.dispatchEvent(new Event('timeupdate', { bubbles: true }));
    await vi.waitFor(() => {
      expect(host?.hidden).toBe(true);
    });
    const requestsDuringAd = requests.length;
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(host?.hidden).toBe(true);
    expect(requests.length).toBe(requestsDuringAd);

    player.classList.remove('ad-showing');
    // Resume at the main playhead that the ad interrupted, then advance normally.
    video.currentTime = 0.4;
    video.dispatchEvent(new Event('timeupdate', { bubbles: true }));
    window.dispatchEvent(new Event('timeupdate', { bubbles: true }));
    await vi.waitFor(() => {
      expect(host?.hidden).toBe(false);
      expect(host?.getAttribute('data-sakutto-caption')).toBe(
        fakeTranslateText(lines[0] ?? '', 'ja'),
      );
    });
    expect((session as unknown as { vodPrefetch: unknown }).vodPrefetch).not.toBeNull();
    expect(requests.filter((text) => text === firstLine)).toHaveLength(firstLineRequests);

    const destinationIndex = 25;
    const destination = lines[destinationIndex] ?? '';
    video.currentTime = destinationIndex * 4 + 0.4;
    window.dispatchEvent(new Event('seeking', { bubbles: true }));
    window.dispatchEvent(new Event('seeked', { bubbles: true }));
    await vi.waitFor(() => {
      expect(host?.getAttribute('data-sakutto-original')).toBe(destination);
      expect(host?.getAttribute('data-sakutto-caption')).toBe(fakeTranslateText(destination, 'ja'));
    });
    expect(requests).toContain(destination);
    session.stop();
  });

  it('resumes VTT captions after a YouTube ad at the main playhead', async () => {
    const lines = [
      'The station opens at dawn.',
      'A red train waits.',
      'The north window sells tickets.',
      'The last train departs.',
    ];
    const vtt = `WEBVTT

00:00:00.000 --> 00:00:02.000
${lines[0]}

00:00:04.000 --> 00:00:06.000
${lines[1]}

00:00:08.000 --> 00:00:10.000
${lines[2]}

00:00:12.000 --> 00:00:14.000
${lines[3]}
`;
    document.body.innerHTML = `
      <div id="movie_player" class="html5-video-player">
        <video id="player" class="html5-main-video"></video>
      </div>
      <script>
        var ytInitialPlayerResponse = {
          "captions": {
            "playerCaptionsTracklistRenderer": {
              "captionTracks": [{
                "baseUrl": "/youtube-timedtext.json",
                "languageCode": "en",
                "name": { "simpleText": "English" }
              }]
            }
          }
        };
      </script>
    `;
    const video = document.querySelector('video') as HTMLVideoElement;
    stubMedia(video, { paused: false, width: 640, height: 360, currentTime: 0.4, duration: 20 });
    const requests: string[] = [];
    const counted: PageEngine = {
      async *translate(segments, options) {
        for (const segment of segments) {
          requests.push(segment.text);
          yield {
            id: segment.id,
            final: fakeTranslateText(segment.text, options.tgt),
            engine: 'plamo',
          };
        }
      },
    };
    const session = new VideoCaptionSession(document, {
      engine: counted,
      labels,
      preferences: {
        enabled: true,
        targetLanguage: 'ja',
        form: 'polite',
        display: 'bilingual',
        tier: 'c1',
      },
      readTrack: async (url) => (url.includes('fmt=vtt') ? vtt : ''),
    });
    session.start();
    const host = document.querySelector('sakutto-captions') as HTMLElement | null;
    await vi.waitFor(() => {
      expect(host?.getAttribute('data-sakutto-caption')).toBe(
        fakeTranslateText(lines[0] ?? '', 'ja'),
      );
    });
    const loaded = (session as unknown as { loaded: { source?: string } | null }).loaded;
    expect(loaded?.source).toBe('cue-list');

    const player = document.getElementById('movie_player') as HTMLElement;
    player.classList.add('ad-showing');
    video.currentTime = 12.4;
    video.dispatchEvent(new Event('timeupdate', { bubbles: true }));
    window.dispatchEvent(new Event('timeupdate', { bubbles: true }));
    await vi.waitFor(() => {
      expect(host?.hidden).toBe(true);
    });
    const requestsDuringAd = requests.length;
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(host?.hidden).toBe(true);
    expect(requests).not.toContain(lines[3]);
    expect(requests.length).toBe(requestsDuringAd);

    player.classList.remove('ad-showing');
    video.currentTime = 0.4;
    video.dispatchEvent(new Event('timeupdate', { bubbles: true }));
    window.dispatchEvent(new Event('timeupdate', { bubbles: true }));
    await vi.waitFor(() => {
      expect(host?.hidden).toBe(false);
      expect(host?.getAttribute('data-sakutto-caption')).toBe(
        fakeTranslateText(lines[0] ?? '', 'ja'),
      );
    });

    video.currentTime = 12.4;
    video.dispatchEvent(new Event('timeupdate', { bubbles: true }));
    window.dispatchEvent(new Event('timeupdate', { bubbles: true }));
    await vi.waitFor(() => {
      expect(host?.getAttribute('data-sakutto-original')).toBe(lines[3]);
      expect(host?.getAttribute('data-sakutto-caption')).toBe(
        fakeTranslateText(lines[3] ?? '', 'ja'),
      );
    });
    expect(requests).toContain(lines[3]);
    session.stop();
  });

  it('hides the original line when display switches to replace', async () => {
    document.body.innerHTML = `
      <div id="movie_player" class="html5-video-player">
        <div class="html5-video-container">
          <video id="player" class="html5-main-video"></video>
        </div>
        <div class="ytp-chrome-bottom"></div>
      </div>
      <script>
        var ytInitialPlayerResponse = {
          "captions": {
            "playerCaptionsTracklistRenderer": {
              "captionTracks": [{
                "baseUrl": "/youtube-timedtext.json",
                "languageCode": "en",
                "name": { "simpleText": "English" }
              }]
            }
          }
        };
      </script>
    `;
    const video = document.querySelector('video');
    if (video) video.currentTime = 0.4;
    const session = new VideoCaptionSession(document, {
      engine,
      labels,
      preferences: {
        enabled: true,
        targetLanguage: 'ja',
        form: 'polite',
        display: 'bilingual',
        tier: 'g',
      },
      readTrack: async () => JSON.stringify(TIMEDTEXT),
    });
    session.start();
    await vi.waitFor(() => {
      expect(
        document.querySelector('sakutto-captions')?.getAttribute('data-sakutto-show-original'),
      ).toBe('1');
    });
    expect(document.querySelector('sakutto-captions')?.parentElement?.id).toBe('movie_player');
    session.setPreferences({
      enabled: true,
      targetLanguage: 'ja',
      form: 'polite',
      display: 'replace',
      tier: 'g',
    });
    expect(
      document.querySelector('sakutto-captions')?.getAttribute('data-sakutto-show-original'),
    ).toBe('0');
    session.stop();
  });

  it('places the overlay from a stored per-site percent and returns to default when cleared', async () => {
    document.body.innerHTML = `
      <div id="movie_player" class="html5-video-player">
        <div class="html5-video-container">
          <video id="player" class="html5-main-video"></video>
        </div>
        <div class="ytp-chrome-bottom"></div>
      </div>
      <script>
        var ytInitialPlayerResponse = {
          "captions": {
            "playerCaptionsTracklistRenderer": {
              "captionTracks": [{
                "baseUrl": "/youtube-timedtext.json",
                "languageCode": "en",
                "name": { "simpleText": "English" }
              }]
            }
          }
        };
      </script>
    `;
    const player = document.getElementById('movie_player') as HTMLElement;
    const video = document.querySelector('video') as HTMLVideoElement;
    video.currentTime = 0.4;
    const box = {
      x: 0,
      y: 0,
      left: 0,
      top: 0,
      right: 640,
      bottom: 360,
      width: 640,
      height: 360,
      toJSON() {
        return {};
      },
    } as DOMRect;
    player.getBoundingClientRect = () => box;
    video.getBoundingClientRect = () => box;
    const session = new VideoCaptionSession(document, {
      engine,
      labels,
      preferences: {
        enabled: true,
        targetLanguage: 'ja',
        form: 'polite',
        display: 'bilingual',
        tier: 'g',
        position: { x: 28, y: 36 },
      },
      readTrack: async () => JSON.stringify(TIMEDTEXT),
    });
    session.start();
    await vi.waitFor(() => {
      expect(document.querySelector('sakutto-captions')?.getAttribute('data-sakutto-caption')).toBe(
        fakeTranslateText('The station opens at dawn.', 'ja'),
      );
    });
    const host = document.querySelector('sakutto-captions') as HTMLElement;
    expect(host.style.left).toBe('28%');
    expect(host.style.top).toBe('36%');
    expect(host.style.transform).toBe('translate(-50%, -50%)');
    session.setPreferences({
      enabled: true,
      targetLanguage: 'ja',
      form: 'polite',
      display: 'bilingual',
      tier: 'g',
      position: null,
    });
    expect(host.style.left).toBe('50%');
    expect(host.style.top).toBe('auto');
    expect(host.style.transform).toBe('translateX(-50%)');
    session.stop();
  });

  it('shows the live original immediately and replaces it with the translation', async () => {
    document.body.innerHTML = `
      <div id="movie_player" class="html5-video-player ytp-live">
        <video id="player" class="html5-main-video"></video>
        <div class="ytp-caption-window-container">
          <span class="ytp-caption-segment">The station opens at dawn.</span>
        </div>
      </div>
      <script>
        var ytInitialPlayerResponse = {
          "videoDetails": { "videoId": "fixturelive01", "isLive": true }
        };
      </script>
    `;
    const video = document.querySelector('video');
    if (video) video.currentTime = 0.4;

    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const session = new VideoCaptionSession(document, {
      engine: delayedEngine(gate),
      labels,
      preferences: {
        enabled: true,
        targetLanguage: 'ja',
        form: 'polite',
        display: 'bilingual',
        tier: 'g',
      },
      readTrack: async () => '',
    });
    session.start();
    await new Promise((resolve) => setTimeout(resolve, 40));
    const pendingHost = document.querySelector('sakutto-captions');
    expect(pendingHost?.getAttribute('data-sakutto-caption')).not.toBe(
      'The station opens at dawn.',
    );
    expect(pendingHost?.textContent ?? '').not.toContain('Translating');
    expect(pendingHost?.getAttribute('data-sakutto-original')).toBe('The station opens at dawn.');
    expect(pendingHost?.hasAttribute('data-sakutto-caption')).toBe(false);
    expect(document.querySelector('style[data-sakutto="captions"]')).not.toBeNull();
    expect(document.documentElement.getAttribute('data-sakutto-captions')).toBe('overlay');
    expect(document.querySelector('.ytp-caption-segment')?.textContent).toBe(
      'The station opens at dawn.',
    );
    release?.();
    await vi.waitFor(() => {
      expect(document.querySelector('sakutto-captions')?.getAttribute('data-sakutto-caption')).toBe(
        fakeTranslateText('The station opens at dawn.', 'ja'),
      );
      expect(
        document.querySelector('sakutto-captions')?.getAttribute('data-sakutto-original'),
      ).toBe('The station opens at dawn.');
    });
    session.stop();
  });

  it('does not refetch empty timedtext on DOM mutations', async () => {
    document.body.innerHTML = `
      <div id="movie_player">
        <video id="player" class="html5-main-video"></video>
        <div class="ytp-caption-window-container">
          <span class="ytp-caption-segment">The station opens at dawn.</span>
        </div>
      </div>
      <script>
        var ytInitialPlayerResponse = {
          "videoDetails": { "defaultAudioLanguage": "en" },
          "captions": {
            "playerCaptionsTracklistRenderer": {
              "captionTracks": [{
                "baseUrl": "/youtube-timedtext.json",
                "languageCode": "en",
                "name": { "simpleText": "English" }
              }]
            }
          }
        };
      </script>
    `;
    const video = document.querySelector('video');
    if (video) video.currentTime = 0.4;
    let fetches = 0;
    const session = new VideoCaptionSession(document, {
      engine,
      labels,
      preferences: {
        enabled: true,
        targetLanguage: 'ja',
        form: 'polite',
        display: 'bilingual',
        tier: 'g',
      },
      readTrack: async () => {
        fetches += 1;
        return '';
      },
    });
    session.start();
    await vi.waitFor(() => {
      expect(
        document.querySelector('sakutto-captions')?.getAttribute('data-sakutto-original'),
      ).toBe('The station opens at dawn.');
    });
    const segment = document.querySelector('.ytp-caption-segment');
    for (let index = 0; index < 40; index += 1) {
      if (segment) segment.textContent = `The station opens at dawn. ${String(index)}`;
      document.body.append(document.createElement('div'));
    }
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(fetches).toBeLessThanOrEqual(3);
    // json3 then vtt on the first empty attempt; mutations must not add more.
    expect(fetches).toBe(2);
    session.stop();
  });

  it('translates a synthetic X VTT on the playing video only', async () => {
    const { Window } = await import('happy-dom');
    const view = new Window({ url: 'https://x.com/i/status/1' });
    const doc = view.document;
    doc.body.innerHTML = `
      <video id="idle"></video>
      <video id="playing">
        <track kind="subtitles" src="https://video.twimg.com/subtitles/fixture.vtt" srclang="en" />
      </video>
    `;
    const idle = doc.querySelector('#idle') as unknown as HTMLVideoElement;
    const playing = doc.querySelector('#playing') as unknown as HTMLVideoElement;
    stubMedia(idle, { paused: true, width: 800, height: 450 });
    stubMedia(playing, { paused: false, width: 320, height: 180, currentTime: 0.4 });

    const session = new VideoCaptionSession(doc as unknown as Document, {
      engine,
      labels,
      preferences: {
        enabled: true,
        targetLanguage: 'ja',
        form: 'polite',
        display: 'bilingual',
        tier: 'g',
      },
      readTrack: async () => `WEBVTT

00:00:00.000 --> 00:00:02.000
The station opens at dawn.
`,
    });
    session.start();
    await vi.waitFor(() => {
      expect(doc.querySelector('sakutto-captions')?.getAttribute('data-sakutto-original')).toBe(
        'The station opens at dawn.',
      );
    });
    session.stop();
    view.close();
  });

  it('paints an X VTT whose cues start one hour in', async () => {
    const { Window } = await import('happy-dom');
    const view = new Window({ url: 'https://x.com/i/status/1' });
    const doc = view.document;
    doc.body.innerHTML = `
      <video id="playing">
        <track kind="subtitles" src="https://video.twimg.com/subtitles/fixture.vtt" srclang="en" />
      </video>
    `;
    const playing = doc.querySelector('#playing') as unknown as HTMLVideoElement;
    stubMedia(playing, { paused: false, width: 320, height: 180, currentTime: 2, duration: 86.7 });

    const session = new VideoCaptionSession(doc as unknown as Document, {
      engine,
      labels,
      preferences: {
        enabled: true,
        targetLanguage: 'ja',
        form: 'polite',
        display: 'bilingual',
        tier: 'g',
      },
      readTrack: async () => `WEBVTT

01:00:01.583 --> 01:00:04.000
The station opens at dawn.
`,
    });
    session.start();
    await vi.waitFor(() => {
      expect(doc.querySelector('sakutto-captions')?.getAttribute('data-sakutto-original')).toBe(
        'The station opens at dawn.',
      );
    });
    session.stop();
    view.close();
  });

  it('ignores a YouTube auto-translate window so Japanese cannot leak into the source', async () => {
    document.body.innerHTML = `
      <div id="movie_player">
        <video id="player" class="html5-main-video"></video>
        <div class="ytp-caption-window-container">
          <div class="caption-window" lang="en">
            <span class="ytp-caption-segment">the north window sells tickets that do not require a reservation.</span>
          </div>
          <div class="caption-window" lang="ja">
            <span class="ytp-caption-segment">北側窓口では予約不要の切符を売っています。</span>
          </div>
        </div>
      </div>
      <script>
        var ytInitialPlayerResponse = {
          "videoDetails": { "defaultAudioLanguage": "en" },
          "captions": {
            "playerCaptionsTracklistRenderer": {
              "captionTracks": [{
                "baseUrl": "/youtube-timedtext.json",
                "languageCode": "en",
                "name": { "simpleText": "English" }
              }]
            }
          }
        };
      </script>
    `;
    const video = document.querySelector('video');
    if (video) video.currentTime = 0.4;
    const session = new VideoCaptionSession(document, {
      engine,
      labels,
      preferences: {
        enabled: true,
        targetLanguage: 'ja',
        form: 'polite',
        display: 'bilingual',
        tier: 'g',
      },
      readTrack: async () => '',
    });
    session.start();
    await vi.waitFor(() => {
      expect(
        document.querySelector('sakutto-captions')?.getAttribute('data-sakutto-original'),
      ).toBe('the north window sells tickets that do not require a reservation.');
    });
    const original = document
      .querySelector('sakutto-captions')
      ?.getAttribute('data-sakutto-original');
    expect(original).not.toMatch(/北側|切符|予約/);
    expect(
      document.querySelector('sakutto-captions')?.getAttribute('data-sakutto-caption'),
    ).not.toMatch(/北側窓口では/);

    const english = document.querySelector('.caption-window[lang="en"] .ytp-caption-segment');
    if (english) {
      english.textContent = 'a red train waits at platform two.';
    }
    await vi.waitFor(
      () => {
        const next = document
          .querySelector('sakutto-captions')
          ?.getAttribute('data-sakutto-original');
        expect(next).toBe('a red train waits at platform two.');
      },
      { timeout: 3_000 },
    );
    expect(
      document.querySelector('sakutto-captions')?.getAttribute('data-sakutto-original'),
    ).not.toMatch(/北側|切符|予約/);
    session.stop();
  });

  it('paints nothing when the playing X video has no captions', async () => {
    const { Window } = await import('happy-dom');
    const view = new Window({ url: 'https://x.com/i/status/1' });
    const doc = view.document;
    doc.body.innerHTML = '<video id="playing"></video>';
    const playing = doc.querySelector('#playing') as unknown as HTMLVideoElement;
    stubMedia(playing, { paused: false, width: 320, height: 180, currentTime: 0.4 });

    const session = new VideoCaptionSession(doc as unknown as Document, {
      engine,
      labels,
      preferences: {
        enabled: true,
        targetLanguage: 'ja',
        form: 'polite',
        display: 'bilingual',
        tier: 'g',
      },
      readTrack: async () => {
        throw new Error('no captions should be fetched');
      },
    });
    session.start();
    await new Promise((resolve) => setTimeout(resolve, 50));
    const host = doc.querySelector('sakutto-captions');
    expect(host?.hasAttribute('data-sakutto-caption')).toBeFalsy();
    expect(host?.hasAttribute('hidden')).toBe(true);
    session.stop();
    view.close();
  });

  it('picks up an inline X play event without a DOM mutation or fullscreen', async () => {
    const { Window } = await import('happy-dom');
    const view = new Window({ url: 'https://x.com/i/status/1' });
    const doc = view.document;
    doc.body.innerHTML = `
      <div data-testid="videoPlayer">
        <video id="playing">
          <track kind="subtitles" src="https://video.twimg.com/subtitles/fixture.vtt" srclang="en" />
        </video>
      </div>
    `;
    const playing = doc.querySelector('#playing') as unknown as HTMLVideoElement;
    const media = { paused: true };
    stubMedia(playing, { paused: true, width: 320, height: 180, currentTime: 0.4 });
    Object.defineProperty(playing, 'paused', { configurable: true, get: () => media.paused });

    const session = new VideoCaptionSession(doc as unknown as Document, {
      engine,
      labels,
      preferences: {
        enabled: true,
        targetLanguage: 'ja',
        form: 'polite',
        display: 'bilingual',
        tier: 'g',
      },
      readTrack: async () => `WEBVTT

00:00:00.000 --> 00:00:02.000
The station opens at dawn.
`,
    });
    session.start();
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(doc.querySelector('sakutto-captions')?.hasAttribute('data-sakutto-caption')).toBeFalsy();

    media.paused = false;
    (playing as unknown as { dispatchEvent(event: unknown): boolean }).dispatchEvent(
      new view.Event('play', { bubbles: true }),
    );
    (view as unknown as { dispatchEvent(event: unknown): boolean }).dispatchEvent(
      new view.Event('play', { bubbles: true }),
    );
    await vi.waitFor(() => {
      expect(doc.querySelector('sakutto-captions')?.getAttribute('data-sakutto-original')).toBe(
        'The station opens at dawn.',
      );
    });
    const hide = doc.querySelector('style[data-sakutto="captions"]')?.textContent ?? '';
    expect(hide).toContain('video::cue');
    expect(hide).toContain('videoPlayer');
    session.stop();
    view.close();
  });

  it('applies caption size immediately and hides native X captions', async () => {
    const { Window } = await import('happy-dom');
    const view = new Window({ url: 'https://x.com/i/status/1' });
    const doc = view.document;
    doc.body.innerHTML = `
      <div data-testid="videoPlayer">
        <video id="playing">
          <track kind="subtitles" src="https://video.twimg.com/subtitles/fixture.vtt" srclang="en" />
        </video>
        <div class="native-caption" aria-live="polite" style="position:absolute;text-shadow:0 0 2px #000">
          The station opens at dawn.
        </div>
      </div>
    `;
    const playing = doc.querySelector('#playing') as unknown as HTMLVideoElement;
    stubMedia(playing, { paused: false, width: 320, height: 180, currentTime: 0.4 });

    const session = new VideoCaptionSession(doc as unknown as Document, {
      engine,
      labels,
      preferences: {
        enabled: true,
        targetLanguage: 'ja',
        form: 'polite',
        display: 'bilingual',
        tier: 'g',
        size: 80,
      },
      readTrack: async () => `WEBVTT

00:00:00.000 --> 00:00:02.000
The station opens at dawn.
`,
    });
    session.start();
    await vi.waitFor(() => {
      expect(doc.querySelector('sakutto-captions')?.getAttribute('data-sakutto-original')).toBe(
        'The station opens at dawn.',
      );
    });
    const host = doc.querySelector('sakutto-captions') as unknown as HTMLElement;
    const atDefault = Number.parseFloat(host.style.getPropertyValue('--sakutto-caption-size'));
    session.setPreferences({
      enabled: true,
      targetLanguage: 'ja',
      form: 'polite',
      display: 'bilingual',
      tier: 'g',
      size: 150,
    });
    await vi.waitFor(() => {
      expect(
        Number.parseFloat(host.style.getPropertyValue('--sakutto-caption-size')),
      ).toBeGreaterThan(atDefault);
    });
    session.setPreferences({
      enabled: true,
      targetLanguage: 'ja',
      form: 'polite',
      display: 'bilingual',
      tier: 'g',
      size: 50,
    });
    await vi.waitFor(() => {
      expect(Number.parseFloat(host.style.getPropertyValue('--sakutto-caption-size'))).toBeLessThan(
        atDefault,
      );
    });
    const hide = doc.querySelector('style[data-sakutto="captions"]')?.textContent ?? '';
    expect(hide).toContain('::cue');
    expect(hide).toContain('[data-sakutto-native-caption]');
    const closedClassStyle = doc.createElement('style');
    closedClassStyle.textContent = '.is-closed { visibility: hidden; }';
    doc.head.append(closedClassStyle);
    const nativeWithSettings = doc.createElement('div');
    nativeWithSettings.setAttribute('data-sakutto-native-caption', '');
    nativeWithSettings.innerHTML =
      'The station opens at <em>dawn.</em><button>Settings</button>' +
      '<ul class="closed-menu" role="menu" style="visibility: hidden"><li role="menuitem"><button>Subtitles</button></li></ul>' +
      '<ul class="open-menu" role="menu" style="visibility: visible"><li role="menuitem"><button>Japanese</button></li></ul>' +
      '<ul class="toggle-menu is-closed" role="menu"><li role="menuitem"><button>Subtitles</button></li></ul>' +
      '<ul class="collapse show settings-menu" role="menu"><li role="menuitem"><button>Japanese</button></li></ul>';
    doc.body.append(nativeWithSettings);
    const closedMenu = nativeWithSettings.querySelector('.closed-menu');
    const openMenu = nativeWithSettings.querySelector('.open-menu');
    const closedItem = closedMenu?.querySelector('button');
    const openItem = openMenu?.querySelector('button');
    const classClosedMenu = nativeWithSettings.querySelector('.toggle-menu');
    const classClosedItem = classClosedMenu?.querySelector('button');
    const bootstrapOpenMenu = nativeWithSettings.querySelector('.settings-menu');
    const bootstrapOpenItem = bootstrapOpenMenu?.querySelector('button');
    expect(view.getComputedStyle(nativeWithSettings).visibility).toBe('hidden');
    expect(view.getComputedStyle(nativeWithSettings.querySelector('em')!).visibility).toBe(
      'hidden',
    );
    expect(view.getComputedStyle(nativeWithSettings.querySelector('button')!).visibility).toBe(
      'visible',
    );
    expect(closedMenu?.hasAttribute('data-sakutto-native-caption')).toBe(false);
    expect(view.getComputedStyle(closedMenu!).visibility).toBe('hidden');
    expect(view.getComputedStyle(closedItem!).visibility).toBe('hidden');
    expect(view.getComputedStyle(openMenu!).visibility).toBe('visible');
    expect(view.getComputedStyle(openItem!).visibility).toBe('visible');
    expect(view.getComputedStyle(classClosedMenu!).visibility).toBe('hidden');
    expect(view.getComputedStyle(classClosedItem!).visibility).toBe('hidden');
    expect(view.getComputedStyle(bootstrapOpenMenu!).visibility).toBe('visible');
    expect(view.getComputedStyle(bootstrapOpenItem!).visibility).toBe('visible');
    classClosedMenu?.classList.remove('is-closed');
    expect(view.getComputedStyle(classClosedMenu!).visibility).toBe('visible');
    // Opening the lazily mounted panel must win over the mask, while the caption stays hidden.
    if (!closedMenu) throw new Error('expected a settings menu');
    closedMenu.setAttribute('style', 'visibility: visible');
    expect(view.getComputedStyle(closedMenu).visibility).toBe('visible');
    expect(view.getComputedStyle(nativeWithSettings).visibility).toBe('hidden');
    const hiddenMenu = doc.createElement('ul');
    hiddenMenu.setAttribute('role', 'menu');
    hiddenMenu.setAttribute('hidden', '');
    hiddenMenu.innerHTML = '<li role="menuitem"><button>Subtitles</button></li>';
    nativeWithSettings.append(hiddenMenu);
    expect(view.getComputedStyle(hiddenMenu).visibility).toBe('hidden');
    expect(view.getComputedStyle(hiddenMenu.querySelector('button')!).visibility).toBe('hidden');
    hiddenMenu.removeAttribute('hidden');
    expect(view.getComputedStyle(hiddenMenu).visibility).toBe('visible');
    expect(view.getComputedStyle(nativeWithSettings).visibility).toBe('hidden');
    nativeWithSettings.remove();
    session.stop();
    view.close();
  });

  it('translates a generic HTML5 player that is not YouTube or X', async () => {
    const { Window } = await import('happy-dom');
    const view = new Window({ url: 'https://videos.example.com/watch' });
    const doc = view.document;
    doc.body.innerHTML = `
      <video id="player">
        <track kind="subtitles" src="/captions.vtt" srclang="en" />
      </video>
    `;
    const player = doc.querySelector('#player') as unknown as HTMLVideoElement;
    stubMedia(player, { paused: false, width: 640, height: 360, currentTime: 0.4 });
    const session = new VideoCaptionSession(doc as unknown as Document, {
      engine,
      labels,
      preferences: {
        enabled: true,
        targetLanguage: 'ja',
        form: 'polite',
        display: 'bilingual',
        tier: 'g',
        customHosts: ['videos.example.com'],
      },
      readTrack: async () => `WEBVTT

00:00:00.000 --> 00:00:02.000
The station opens at dawn.
`,
    });
    session.start();
    await vi.waitFor(() => {
      expect(doc.querySelector('sakutto-captions')?.getAttribute('data-sakutto-original')).toBe(
        'The station opens at dawn.',
      );
    });
    session.stop();
    view.close();
  });

  it('does not translate a photo caption on an article host', async () => {
    const { Window } = await import('happy-dom');
    const view = new Window({ url: 'https://news.example.net/story' });
    const doc = view.document;
    doc.body.innerHTML = `
      <article>
        <img alt="station platform">
        <p class="caption">The station opens at dawn.</p>
        <video id="related"></video>
      </article>
    `;
    const video = doc.querySelector('#related') as unknown as HTMLVideoElement;
    stubMedia(video, { paused: false, width: 640, height: 360, currentTime: 0.4 });
    const session = new VideoCaptionSession(doc as unknown as Document, {
      engine,
      labels,
      preferences: {
        enabled: true,
        targetLanguage: 'ja',
        form: 'polite',
        display: 'bilingual',
        tier: 'g',
      },
    });
    session.start();
    await new Promise((resolve) => setTimeout(resolve, 80));
    const host = doc.querySelector('sakutto-captions');
    expect(host?.getAttribute('data-sakutto-original')).not.toBe('The station opens at dawn.');
    expect(host?.getAttribute('data-sakutto-caption')).not.toBe(
      fakeTranslateText('The station opens at dawn.', 'ja'),
    );
    session.stop();
    view.close();
  });

  it('translates a generic DOM caption only on an allowed custom host', async () => {
    const { Window } = await import('happy-dom');
    const view = new Window({ url: 'https://videos.example.com/watch' });
    const doc = view.document;
    doc.body.innerHTML = `
      <video id="player"></video>
      <div class="caption">The station opens at dawn.</div>
    `;
    const player = doc.querySelector('#player') as unknown as HTMLVideoElement;
    stubMedia(player, { paused: false, width: 640, height: 360, currentTime: 0.4 });
    const session = new VideoCaptionSession(doc as unknown as Document, {
      engine,
      labels,
      preferences: {
        enabled: true,
        targetLanguage: 'ja',
        form: 'polite',
        display: 'bilingual',
        tier: 'g',
        customHosts: ['*.example.com'],
      },
    });
    session.start();
    await vi.waitFor(() => {
      expect(doc.querySelector('sakutto-captions')?.getAttribute('data-sakutto-original')).toBe(
        'The station opens at dawn.',
      );
    });
    session.stop();
    view.close();
  });

  it('hides every generic native caption line while the translated overlay is visible', async () => {
    const { Window } = await import('happy-dom');
    const view = new Window({ url: 'https://videos.example.com/watch' });
    const doc = view.document;
    doc.body.innerHTML = `
      <div id="player">
        <div class="video-shell">
          <video id="player-video"></video>
          <div class="captions-display">The station opens at dawn.<button aria-haspopup="menu">Settings</button><ul role="menu" style="visibility: hidden"><li role="menuitem">Subtitles</li></ul></div>
        </div>
        <div class="captions-display">駅は夜明けに開きます。</div>
      </div>
      <article><p class="caption">Photo caption outside the player.</p></article>
    `;
    const player = doc.querySelector('#player-video') as unknown as HTMLVideoElement;
    stubMedia(player, { paused: false, width: 640, height: 360, currentTime: 0.4 });
    const session = new VideoCaptionSession(doc as unknown as Document, {
      engine,
      labels,
      preferences: {
        enabled: true,
        targetLanguage: 'ja',
        form: 'polite',
        display: 'replace',
        tier: 'g',
        customHosts: ['videos.example.com'],
      },
    });
    session.start();
    await vi.waitFor(() => {
      expect(doc.querySelector('sakutto-captions')?.getAttribute('data-sakutto-caption')).toBe(
        fakeTranslateText('The station opens at dawn.', 'ja'),
      );
    });
    const nativeCaptions = [...doc.querySelectorAll('.captions-display')];
    expect(nativeCaptions.map((node) => node.getAttribute('data-sakutto-native-caption'))).toEqual([
      '',
      '',
    ]);
    expect(doc.querySelectorAll('sakutto-captions')).toHaveLength(1);
    expect(doc.querySelectorAll('[data-sakutto-native-caption]')).toHaveLength(2);
    const settings = nativeCaptions[0]?.querySelector('button');
    const menu = nativeCaptions[0]?.querySelector('[role="menu"]');
    expect(settings?.hasAttribute('data-sakutto-native-caption')).toBe(false);
    expect(menu?.hasAttribute('data-sakutto-native-caption')).toBe(false);
    expect(doc.querySelector('article .caption')?.hasAttribute('data-sakutto-native-caption')).toBe(
      false,
    );
    session.stop();
    expect(nativeCaptions.map((node) => node.hasAttribute('data-sakutto-native-caption'))).toEqual([
      false,
      false,
    ]);
    view.close();
  });

  it('keeps a photo caption outside the player visible for a custom-host WebVTT track', async () => {
    const { Window } = await import('happy-dom');
    const view = new Window({ url: 'https://videos.example.com/watch' });
    const doc = view.document;
    doc.body.innerHTML = `
      <div class="video-shell">
        <video id="player-video">
          <track kind="subtitles" src="/captions.vtt" srclang="en" />
        </video>
      </div>
      <figure><figcaption class="caption">駅の写真</figcaption></figure>
    `;
    const player = doc.querySelector('#player-video') as unknown as HTMLVideoElement;
    stubMedia(player, { paused: false, width: 640, height: 360, currentTime: 0.4 });
    const session = new VideoCaptionSession(doc as unknown as Document, {
      engine,
      labels,
      preferences: {
        enabled: true,
        targetLanguage: 'ja',
        form: 'polite',
        display: 'bilingual',
        tier: 'g',
        customHosts: ['videos.example.com'],
      },
      readTrack: async () => `WEBVTT

00:00:00.000 --> 00:00:02.000
The station opens at dawn.
`,
    });
    session.start();
    await vi.waitFor(() => {
      expect(doc.querySelector('sakutto-captions')?.getAttribute('data-sakutto-caption')).toBe(
        fakeTranslateText('The station opens at dawn.', 'ja'),
      );
    });
    expect(doc.querySelector('figcaption')?.hasAttribute('data-sakutto-native-caption')).toBe(
      false,
    );
    expect(doc.querySelectorAll('[data-sakutto-native-caption]')).toHaveLength(0);
    session.stop();
    view.close();
  });

  it('re-masks a replaced generic caption node while the track translation stays visible', async () => {
    const { Window } = await import('happy-dom');
    const view = new Window({ url: 'https://videos.example.com/watch' });
    const doc = view.document;
    doc.body.innerHTML = `
      <div id="player">
        <div class="video-shell">
          <video id="player-video">
            <track kind="subtitles" src="/captions.vtt" srclang="en" />
          </video>
        </div>
        <div class="captions-display">The station opens at dawn.</div>
      </div>
    `;
    const player = doc.querySelector('#player-video') as unknown as HTMLVideoElement;
    stubMedia(player, { paused: false, width: 640, height: 360, currentTime: 0.4 });
    const session = new VideoCaptionSession(doc as unknown as Document, {
      engine,
      labels,
      preferences: {
        enabled: true,
        targetLanguage: 'ja',
        form: 'polite',
        display: 'bilingual',
        tier: 'g',
        customHosts: ['videos.example.com'],
      },
      readTrack: async () => `WEBVTT

00:00:00.000 --> 00:00:02.000
The station opens at dawn.
`,
    });
    session.start();
    await vi.waitFor(() => {
      expect(doc.querySelector('sakutto-captions')?.getAttribute('data-sakutto-caption')).toBe(
        fakeTranslateText('The station opens at dawn.', 'ja'),
      );
    });
    const initial = doc.querySelector('.captions-display') as unknown as HTMLElement;
    await vi.waitFor(() => {
      expect(initial.hasAttribute('data-sakutto-native-caption')).toBe(true);
    });
    const replacement = doc.createElement('div');
    replacement.className = 'captions-display';
    replacement.textContent = 'The station opens at dawn.';
    initial.replaceWith(replacement as unknown as Node);
    await vi.waitFor(() => {
      expect(replacement.hasAttribute('data-sakutto-native-caption')).toBe(true);
    });
    expect(doc.querySelectorAll('[data-sakutto-native-caption]')).toHaveLength(1);
    session.stop();
    view.close();
  });

  it('skips idle YouTube text churn but finds a player added in the same batch as text', async () => {
    const { Window } = await import('happy-dom');
    const view = new Window({ url: 'https://www.youtube.com/watch?v=videoA00001' });
    const doc = view.document;
    const counter = doc.createElement('span');
    doc.body.append(counter);
    const session = new VideoCaptionSession(doc as unknown as Document, {
      engine,
      labels,
      preferences: captionPreferences(),
      readTrack: async () => JSON.stringify(TIMEDTEXT),
    });
    session.start();
    const queries = vi.spyOn(doc, 'querySelectorAll');
    try {
      for (const count of ['1', '2', '']) {
        counter.textContent = count;
        await Promise.resolve();
      }
      expect(queries).not.toHaveBeenCalledWith('video');

      counter.textContent = '3';
      const player = doc.createElement('div');
      player.innerHTML = youtubeWatchMarkup('videoA00001', true);
      const video = player.querySelector('video') as unknown as HTMLVideoElement;
      stubMedia(video, { paused: false, width: 640, height: 360, currentTime: 0.4 });
      doc.body.append(player);
      await vi.waitFor(() => {
        expect(doc.querySelector('sakutto-captions')?.getAttribute('data-sakutto-original')).toBe(
          'The station opens at dawn.',
        );
      });

      queries.mockClear();
      player.remove();
      counter.textContent = '4';
      await Promise.resolve();
      expect(queries).toHaveBeenCalledWith('video');
    } finally {
      queries.mockRestore();
      session.stop();
      view.close();
    }
  });

  it('still discovers the first YouTube video on a text-only update after an ad', async () => {
    const { Window } = await import('happy-dom');
    const view = new Window({ url: 'https://www.youtube.com/watch?v=videoA00001' });
    const doc = view.document;
    const session = new VideoCaptionSession(doc as unknown as Document, {
      engine,
      labels,
      preferences: captionPreferences(),
      readTrack: async () => JSON.stringify(TIMEDTEXT),
    });
    try {
      session.start();
      doc.body.innerHTML = youtubeWatchMarkup('videoA00001', true);
      const player = doc.getElementById('movie_player')!;
      player.classList.add('ad-showing');
      const video = player.querySelector('video') as unknown as HTMLVideoElement;
      stubMedia(video, { paused: false, width: 640, height: 360, currentTime: 0.4 });
      await Promise.resolve();
      expect(doc.querySelector('sakutto-captions')).toBeNull();
      // No video has been bound yet, so there is no player observer for the class.
      player.classList.remove('ad-showing');
      // The live timer can notice the ad ended before the first text mutation.
      (session as unknown as { pollLive(): void }).pollLive();
      doc.body.append('updated');
      await Promise.resolve();
      expect(doc.querySelector('sakutto-captions')).not.toBeNull();
    } finally {
      session.stop();
      view.close();
    }
  });

  it('clears the overlay when YouTube navigates to a video with no captions', async () => {
    const { Window } = await import('happy-dom');
    const view = new Window({ url: 'https://www.youtube.com/watch?v=videoA00001' });
    const doc = view.document;
    doc.body.innerHTML = youtubeWatchMarkup('videoA00001', true);
    const video = doc.querySelector('video') as unknown as HTMLVideoElement;
    stubMedia(video, { paused: false, width: 640, height: 360, currentTime: 0.4 });

    const session = new VideoCaptionSession(doc as unknown as Document, {
      engine,
      labels,
      preferences: {
        enabled: true,
        targetLanguage: 'ja',
        form: 'polite',
        display: 'bilingual',
        tier: 'g',
      },
      readTrack: async () => JSON.stringify(TIMEDTEXT),
    });
    session.start();
    await vi.waitFor(() => {
      expect(doc.querySelector('sakutto-captions')?.getAttribute('data-sakutto-original')).toBe(
        'The station opens at dawn.',
      );
    });

    view.history.pushState({}, '', 'https://www.youtube.com/watch?v=videoB00002');
    doc.body.innerHTML = youtubeWatchMarkup('videoB00002', false);
    stubMedia(doc.querySelector('video') as unknown as HTMLVideoElement, {
      paused: false,
      width: 640,
      height: 360,
      currentTime: 0.4,
    });
    doc.dispatchEvent(new view.Event('yt-navigate-finish'));
    await vi.waitFor(() => {
      const host = doc.querySelector('sakutto-captions');
      expect(host?.hasAttribute('data-sakutto-caption')).toBeFalsy();
      expect(host?.hasAttribute('data-sakutto-original')).toBeFalsy();
      expect(host?.hasAttribute('hidden') || host == null).toBeTruthy();
    });
    session.stop();
    view.close();
  });

  it('clears captions when the YouTube watch id changes without a navigate event', async () => {
    const { Window } = await import('happy-dom');
    const view = new Window({ url: 'https://www.youtube.com/watch?v=videoA00001' });
    const doc = view.document;
    doc.body.innerHTML = youtubeWatchMarkup('videoA00001', true);
    const video = doc.querySelector('video') as unknown as HTMLVideoElement;
    stubMedia(video, { paused: false, width: 640, height: 360, currentTime: 0.4 });

    const session = new VideoCaptionSession(doc as unknown as Document, {
      engine,
      labels,
      preferences: {
        enabled: true,
        targetLanguage: 'ja',
        form: 'polite',
        display: 'bilingual',
        tier: 'g',
      },
      readTrack: async () => JSON.stringify(TIMEDTEXT),
    });
    session.start();
    await vi.waitFor(() => {
      expect(doc.querySelector('sakutto-captions')?.getAttribute('data-sakutto-original')).toBe(
        'The station opens at dawn.',
      );
    });

    view.history.pushState({}, '', 'https://www.youtube.com/watch?v=videoB00002');
    const script = doc.querySelector('script');
    if (script) {
      script.textContent = `var ytInitialPlayerResponse = {
        "videoDetails": { "videoId": "videoB00002" }
      };`;
    }
    (video as unknown as { dispatchEvent(event: unknown): boolean }).dispatchEvent(
      new view.Event('timeupdate'),
    );
    await vi.waitFor(() => {
      const host = doc.querySelector('sakutto-captions');
      expect(host?.hasAttribute('data-sakutto-caption')).toBeFalsy();
      expect(host?.hasAttribute('data-sakutto-original')).toBeFalsy();
    });
    session.stop();
    view.close();
  });

  it('does not paint the previous YouTube cues after navigating to another captioned video', async () => {
    const { Window } = await import('happy-dom');
    const view = new Window({ url: 'https://www.youtube.com/watch?v=videoA00001' });
    const doc = view.document;
    doc.body.innerHTML = youtubeWatchMarkup('videoA00001', true);
    stubMedia(doc.querySelector('video') as unknown as HTMLVideoElement, {
      paused: false,
      width: 640,
      height: 360,
      currentTime: 0.4,
    });

    const session = new VideoCaptionSession(doc as unknown as Document, {
      engine,
      labels,
      preferences: {
        enabled: true,
        targetLanguage: 'ja',
        form: 'polite',
        display: 'bilingual',
        tier: 'g',
      },
      readTrack: async (url) => {
        if (url.includes('videoB')) {
          return JSON.stringify({
            events: [
              {
                tStartMs: 0,
                dDurationMs: 4000,
                segs: [{ utf8: 'Tickets are sold at the north window.' }],
              },
            ],
          });
        }
        return JSON.stringify(TIMEDTEXT);
      },
    });
    session.start();
    await vi.waitFor(() => {
      expect(doc.querySelector('sakutto-captions')?.getAttribute('data-sakutto-original')).toBe(
        'The station opens at dawn.',
      );
    });

    view.history.pushState({}, '', 'https://www.youtube.com/watch?v=videoB00002');
    doc.body.innerHTML = youtubeWatchMarkup('videoB00002', true);
    stubMedia(doc.querySelector('video') as unknown as HTMLVideoElement, {
      paused: false,
      width: 640,
      height: 360,
      currentTime: 0.4,
    });
    doc.dispatchEvent(new view.Event('yt-navigate-finish'));
    await vi.waitFor(() => {
      expect(doc.querySelector('sakutto-captions')?.getAttribute('data-sakutto-original')).toBe(
        'Tickets are sold at the north window.',
      );
    });
    expect(doc.querySelector('sakutto-captions')?.getAttribute('data-sakutto-original')).not.toBe(
      'The station opens at dawn.',
    );
    session.stop();
    view.close();
  });

  it('drops an in-flight translation from the previous X video', async () => {
    const { Window } = await import('happy-dom');
    const view = new Window({ url: 'https://x.com/i/status/1' });
    const doc = view.document;
    doc.body.innerHTML = `
      <div data-testid="videoPlayer">
        <video id="first">
          <track kind="subtitles" src="https://video.twimg.com/subtitles/a.vtt" srclang="en" />
        </video>
      </div>
    `;
    const first = doc.querySelector('#first') as unknown as HTMLVideoElement;
    const media = { paused: false };
    stubMedia(first, { paused: false, width: 320, height: 180, currentTime: 0.4 });
    Object.defineProperty(first, 'paused', { configurable: true, get: () => media.paused });

    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const session = new VideoCaptionSession(doc as unknown as Document, {
      engine: delayedEngine(gate),
      labels,
      preferences: {
        enabled: true,
        targetLanguage: 'ja',
        form: 'polite',
        display: 'bilingual',
        tier: 'g',
      },
      readTrack: async (url) =>
        url.includes('a.vtt')
          ? `WEBVTT

00:00:00.000 --> 00:00:02.000
The station opens at dawn.
`
          : '',
    });
    session.start();
    await new Promise((resolve) => setTimeout(resolve, 40));

    media.paused = true;
    doc.body.innerHTML = `
      <div data-testid="videoPlayer">
        <video id="second"></video>
      </div>
    `;
    const second = doc.querySelector('#second') as unknown as HTMLVideoElement;
    stubMedia(second, { paused: false, width: 320, height: 180, currentTime: 0.4 });
    (second as unknown as { dispatchEvent(event: unknown): boolean }).dispatchEvent(
      new view.Event('play', { bubbles: true }),
    );
    release();
    await new Promise((resolve) => setTimeout(resolve, 80));
    const host = doc.querySelector('sakutto-captions');
    expect(host?.getAttribute('data-sakutto-original')).not.toBe('The station opens at dawn.');
    expect(host?.hasAttribute('data-sakutto-caption')).toBeFalsy();
    session.stop();
    view.close();
  });

  it('clears the overlay when a generic player src changes to a file without tracks', async () => {
    const { Window } = await import('happy-dom');
    const view = new Window({ url: 'https://videos.example.com/watch' });
    const doc = view.document;
    doc.body.innerHTML = `
      <video id="player" src="https://videos.example.com/a.mp4">
        <track kind="subtitles" src="/captions.vtt" srclang="en" />
      </video>
    `;
    const player = doc.querySelector('#player') as unknown as HTMLVideoElement;
    stubMedia(player, { paused: false, width: 640, height: 360, currentTime: 0.4 });
    const session = new VideoCaptionSession(doc as unknown as Document, {
      engine,
      labels,
      preferences: {
        enabled: true,
        targetLanguage: 'ja',
        form: 'polite',
        display: 'bilingual',
        tier: 'g',
        customHosts: ['videos.example.com'],
      },
      readTrack: async (url) =>
        url.includes('captions.vtt')
          ? `WEBVTT

00:00:00.000 --> 00:00:02.000
The station opens at dawn.
`
          : '',
    });
    session.start();
    await vi.waitFor(() => {
      expect(doc.querySelector('sakutto-captions')?.getAttribute('data-sakutto-original')).toBe(
        'The station opens at dawn.',
      );
    });

    player.removeAttribute('src');
    player.src = 'https://videos.example.com/b.mp4';
    player.querySelector('track')?.remove();
    (player as unknown as { dispatchEvent(event: unknown): boolean }).dispatchEvent(
      new view.Event('emptied'),
    );
    (player as unknown as { dispatchEvent(event: unknown): boolean }).dispatchEvent(
      new view.Event('loadstart'),
    );
    await vi.waitFor(() => {
      const host = doc.querySelector('sakutto-captions');
      expect(host?.hasAttribute('data-sakutto-caption')).toBeFalsy();
      expect(host?.hasAttribute('data-sakutto-original')).toBeFalsy();
    });
    session.stop();
    view.close();
  });

  it('leaves native YouTube captions in place when the source is already the target language', async () => {
    document.body.innerHTML = `
      <div id="movie_player">
        <video id="player" class="html5-main-video"></video>
        <div class="ytp-caption-window-container">
          <span class="ytp-caption-segment">駅は夜明けに開きます。</span>
        </div>
      </div>
      <script>
        var ytInitialPlayerResponse = {
          "captions": {
            "playerCaptionsTracklistRenderer": {
              "captionTracks": [{
                "baseUrl": "/youtube-timedtext.json",
                "languageCode": "ja",
                "name": { "simpleText": "Japanese" }
              }]
            }
          }
        };
      </script>
    `;
    const video = document.querySelector('video');
    if (video) video.currentTime = 0.4;
    let fetches = 0;
    const session = new VideoCaptionSession(document, {
      engine,
      labels,
      preferences: {
        enabled: true,
        targetLanguage: 'ja',
        form: 'polite',
        display: 'bilingual',
        tier: 'g',
      },
      readTrack: async () => {
        fetches += 1;
        return JSON.stringify(JA_TIMEDTEXT);
      },
    });
    session.start();
    await vi.waitFor(() => {
      expect(document.documentElement.getAttribute('data-sakutto-captions')).toBe('native');
    });
    expect(
      document.querySelector('sakutto-captions')?.getAttribute('data-sakutto-caption'),
    ).toBeNull();
    expect(document.querySelector('style[data-sakutto="captions"]')).toBeNull();
    expect(document.querySelector('.ytp-caption-segment')?.textContent).toBe(
      '駅は夜明けに開きます。',
    );
    expect(fetches).toBe(0);
    session.stop();
  });

  it('still hides native captions and strips auto-translate when the source is English', async () => {
    document.body.innerHTML = `
      <div id="movie_player">
        <video id="player" class="html5-main-video"></video>
        <div class="ytp-caption-window-container">
          <div class="caption-window" lang="en">
            <span class="ytp-caption-segment">The station opens at dawn.</span>
          </div>
          <div class="caption-window" lang="ja">
            <span class="ytp-caption-segment">駅は夜明けに開きます。</span>
          </div>
        </div>
      </div>
      <script>
        var ytInitialPlayerResponse = {
          "videoDetails": { "defaultAudioLanguage": "en" },
          "captions": {
            "playerCaptionsTracklistRenderer": {
              "captionTracks": [{
                "baseUrl": "/youtube-timedtext.json",
                "languageCode": "en",
                "name": { "simpleText": "English" }
              }]
            }
          }
        };
      </script>
    `;
    const video = document.querySelector('video');
    if (video) video.currentTime = 0.4;
    const session = new VideoCaptionSession(document, {
      engine,
      labels,
      preferences: {
        enabled: true,
        targetLanguage: 'ja',
        form: 'polite',
        display: 'bilingual',
        tier: 'g',
      },
      readTrack: async () => JSON.stringify(TIMEDTEXT),
    });
    session.start();
    await vi.waitFor(() => {
      expect(document.querySelector('sakutto-captions')?.getAttribute('data-sakutto-caption')).toBe(
        fakeTranslateText('The station opens at dawn.', 'ja'),
      );
    });
    expect(document.documentElement.getAttribute('data-sakutto-captions')).toBe('overlay');
    expect(document.querySelector('style[data-sakutto="captions"]')).not.toBeNull();
    expect(
      document.querySelector('sakutto-captions')?.getAttribute('data-sakutto-original'),
    ).not.toMatch(/駅は夜明け/);
    session.stop();
  });

  it('falls back to native captions when the target language is switched to the source', async () => {
    document.body.innerHTML = `
      <div id="movie_player">
        <video id="player" class="html5-main-video"></video>
        <div class="ytp-caption-window-container">
          <span class="ytp-caption-segment">The station opens at dawn.</span>
        </div>
      </div>
      <script>
        var ytInitialPlayerResponse = {
          "captions": {
            "playerCaptionsTracklistRenderer": {
              "captionTracks": [{
                "baseUrl": "/youtube-timedtext.json",
                "languageCode": "en",
                "name": { "simpleText": "English" }
              }]
            }
          }
        };
      </script>
    `;
    const video = document.querySelector('video');
    if (video) video.currentTime = 0.4;
    const session = new VideoCaptionSession(document, {
      engine,
      labels,
      preferences: {
        enabled: true,
        targetLanguage: 'ja',
        form: 'polite',
        display: 'bilingual',
        tier: 'g',
      },
      readTrack: async () => JSON.stringify(TIMEDTEXT),
    });
    session.start();
    await vi.waitFor(() => {
      expect(document.querySelector('sakutto-captions')?.getAttribute('data-sakutto-caption')).toBe(
        fakeTranslateText('The station opens at dawn.', 'ja'),
      );
    });
    expect(document.querySelector('style[data-sakutto="captions"]')).not.toBeNull();
    session.setPreferences({
      enabled: true,
      targetLanguage: 'en',
      form: 'polite',
      display: 'bilingual',
      tier: 'g',
    });
    await vi.waitFor(() => {
      expect(document.documentElement.getAttribute('data-sakutto-captions')).toBe('native');
    });
    expect(
      document.querySelector('sakutto-captions')?.getAttribute('data-sakutto-caption'),
    ).toBeNull();
    expect(document.querySelector('style[data-sakutto="captions"]')).toBeNull();
    session.stop();
  });

  it('retranslates from the playhead into the new target and drops the old language', async () => {
    document.body.innerHTML = `
      <div id="movie_player">
        <video id="player" class="html5-main-video"></video>
      </div>
      <script>
        var ytInitialPlayerResponse = {
          "captions": {
            "playerCaptionsTracklistRenderer": {
              "captionTracks": [{
                "baseUrl": "/youtube-timedtext.json",
                "languageCode": "en",
                "name": { "simpleText": "English" }
              }]
            }
          }
        };
      </script>
    `;
    const video = document.querySelector('video');
    if (video) video.currentTime = 0.4;
    const session = new VideoCaptionSession(document, {
      engine,
      labels,
      preferences: {
        enabled: true,
        targetLanguage: 'ja',
        form: 'polite',
        display: 'bilingual',
        tier: 'g',
      },
      readTrack: async () => JSON.stringify(TIMEDTEXT),
    });
    session.start();
    await vi.waitFor(() => {
      expect(document.querySelector('sakutto-captions')?.getAttribute('data-sakutto-caption')).toBe(
        fakeTranslateText('The station opens at dawn.', 'ja'),
      );
    });
    session.setPreferences({
      enabled: true,
      targetLanguage: 'zh-hans',
      form: 'polite',
      display: 'bilingual',
      tier: 'g',
    });
    await vi.waitFor(() => {
      expect(document.querySelector('sakutto-captions')?.getAttribute('data-sakutto-caption')).toBe(
        fakeTranslateText('The station opens at dawn.', 'zh-hans'),
      );
    });
    const caption = document
      .querySelector('sakutto-captions')
      ?.getAttribute('data-sakutto-caption');
    expect(caption).not.toMatch(/§ja§/);
    expect(caption).toContain('§zh-hans§');
    session.stop();
  });

  it('ignores an in-flight translation after the target language changes', async () => {
    document.body.innerHTML = `
      <div id="movie_player">
        <video id="player" class="html5-main-video"></video>
      </div>
      <script>
        var ytInitialPlayerResponse = {
          "captions": {
            "playerCaptionsTracklistRenderer": {
              "captionTracks": [{
                "baseUrl": "/youtube-timedtext.json",
                "languageCode": "en",
                "name": { "simpleText": "English" }
              }]
            }
          }
        };
      </script>
    `;
    const video = document.querySelector('video');
    if (video) video.currentTime = 0.4;
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const session = new VideoCaptionSession(document, {
      engine: delayedEngine(gate),
      labels,
      preferences: {
        enabled: true,
        targetLanguage: 'ja',
        form: 'polite',
        display: 'bilingual',
        tier: 'g',
      },
      readTrack: async () => JSON.stringify(TIMEDTEXT),
    });
    session.start();
    await new Promise((resolve) => setTimeout(resolve, 40));
    session.setPreferences({
      enabled: true,
      targetLanguage: 'zh-hans',
      form: 'polite',
      display: 'bilingual',
      tier: 'g',
    });
    release?.();
    await vi.waitFor(() => {
      expect(document.querySelector('sakutto-captions')?.getAttribute('data-sakutto-caption')).toBe(
        fakeTranslateText('The station opens at dawn.', 'zh-hans'),
      );
    });
    expect(
      document.querySelector('sakutto-captions')?.getAttribute('data-sakutto-caption'),
    ).not.toMatch(/§ja§/);
    session.stop();
  });

  it('shows the cue original immediately while its first translation is pending', async () => {
    document.body.innerHTML = `
      <div id="movie_player">
        <video id="player" class="html5-main-video"></video>
        <div class="ytp-caption-window-container">
          <span class="ytp-caption-segment">The station opens at dawn.</span>
        </div>
      </div>
      <script>
        var ytInitialPlayerResponse = {
          "captions": {
            "playerCaptionsTracklistRenderer": {
              "captionTracks": [{
                "baseUrl": "/youtube-timedtext.json",
                "languageCode": "en",
                "name": { "simpleText": "English" }
              }]
            }
          }
        };
      </script>
    `;
    const video = document.querySelector('video');
    if (video) video.currentTime = 0.4;
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const session = new VideoCaptionSession(document, {
      engine: delayedEngine(gate),
      labels,
      preferences: {
        enabled: true,
        targetLanguage: 'ja',
        form: 'polite',
        display: 'bilingual',
        tier: 'g',
      },
      readTrack: async () => JSON.stringify(TIMEDTEXT),
    });
    session.start();
    await vi.waitFor(() => {
      expect(document.documentElement.getAttribute('data-sakutto-captions')).toBe('overlay');
    });
    expect(document.querySelector('sakutto-captions')?.hasAttribute('data-sakutto-caption')).toBe(
      false,
    );
    expect(document.querySelector('sakutto-captions')?.getAttribute('data-sakutto-original')).toBe(
      'The station opens at dawn.',
    );
    expect(document.querySelector('style[data-sakutto="captions"]')).not.toBeNull();
    expect(document.querySelector('.ytp-caption-segment')?.textContent).toBe(
      'The station opens at dawn.',
    );
    release?.();
    await vi.waitFor(() => {
      expect(document.querySelector('sakutto-captions')?.getAttribute('data-sakutto-caption')).toBe(
        fakeTranslateText('The station opens at dawn.', 'ja'),
      );
    });
    expect(document.documentElement.getAttribute('data-sakutto-captions')).toBe('overlay');
    expect(document.querySelector('style[data-sakutto="captions"]')).not.toBeNull();
    session.stop();
  });

  it('keeps ja ASR → en overlay translating through later cues and after seek', async () => {
    const asr = {
      events: [
        { tStartMs: 0, dDurationMs: 2500, segs: [{ utf8: '駅は' }] },
        { tStartMs: 400, dDurationMs: 2100, segs: [{ utf8: '駅は夜明けに' }] },
        { tStartMs: 800, dDurationMs: 1700, segs: [{ utf8: '駅は夜明けに開きます' }] },
        { tStartMs: 4200, dDurationMs: 1300, segs: [{ utf8: '赤い列車が2番線で待っています' }] },
        { tStartMs: 7200, dDurationMs: 2500, segs: [{ utf8: '切符は北側の窓口で売っています' }] },
      ],
    };
    document.body.innerHTML = `
      <div id="movie_player">
        <video id="player" class="html5-main-video"></video>
        <div class="ytp-caption-window-container" lang="ja">
          <span class="ytp-caption-segment">駅は夜明けに開きます</span>
        </div>
      </div>
      <script>
        var ytInitialPlayerResponse = {
          "videoDetails": { "videoId": "fixtureasrja1", "defaultAudioLanguage": "ja" },
          "captions": {
            "playerCaptionsTracklistRenderer": {
              "captionTracks": [{
                "baseUrl": "/youtube-timedtext-ja-asr.json?lang=ja&kind=asr&tlang=en",
                "languageCode": "ja",
                "kind": "asr",
                "name": { "simpleText": "Japanese (auto-generated)" },
                "vssId": "a.ja"
              }],
              "audioTracks": [{ "audioTrackId": "ja.0", "defaultCaptionTrackIndex": 0 }],
              "defaultAudioTrackIndex": 0
            }
          }
        };
      </script>
    `;
    const video = document.querySelector('video');
    if (video) {
      stubMedia(video, { paused: false, width: 640, height: 360, currentTime: 0.4, duration: 20 });
    }
    let translations = 0;
    const sources: Array<string | undefined> = [];
    const paced: PageEngine = {
      async *translate(segments, options) {
        translations += 1;
        sources.push(options.src);
        if (translations > 1) {
          await new Promise((resolve) => setTimeout(resolve, 120));
        }
        for (const segment of segments) {
          yield {
            id: segment.id,
            final: fakeTranslateText(segment.text, options.tgt),
            engine: 'plamo',
          };
        }
      },
    };
    const session = new VideoCaptionSession(document, {
      engine: paced,
      labels,
      preferences: {
        enabled: true,
        targetLanguage: 'en',
        form: 'polite',
        display: 'bilingual',
        tier: 'g',
      },
      readTrack: async () => JSON.stringify(asr),
    });
    session.start();
    await vi.waitFor(() => {
      expect(document.querySelector('sakutto-captions')?.getAttribute('data-sakutto-caption')).toBe(
        fakeTranslateText('駅は夜明けに開きます', 'en'),
      );
    });
    expect(document.documentElement.getAttribute('data-sakutto-captions')).toBe('overlay');
    expect(document.querySelector('style[data-sakutto="captions"]')).not.toBeNull();

    if (video) video.currentTime = 4.5;
    video?.dispatchEvent(new Event('timeupdate', { bubbles: true }));
    window.dispatchEvent(new Event('timeupdate', { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(document.documentElement.getAttribute('data-sakutto-captions')).toBe('overlay');
    expect(document.querySelector('sakutto-captions')?.getAttribute('data-sakutto-original')).toBe(
      '赤い列車が2番線で待っています',
    );
    expect(document.querySelector('sakutto-captions')?.hasAttribute('data-sakutto-caption')).toBe(
      false,
    );
    expect(document.querySelector('style[data-sakutto="captions"]')).not.toBeNull();
    await vi.waitFor(() => {
      expect(document.querySelector('sakutto-captions')?.getAttribute('data-sakutto-caption')).toBe(
        fakeTranslateText('赤い列車が2番線で待っています', 'en'),
      );
    });
    expect(document.documentElement.getAttribute('data-sakutto-captions')).toBe('overlay');

    if (video) video.currentTime = 7.4;
    window.dispatchEvent(new Event('seeking', { bubbles: true }));
    window.dispatchEvent(new Event('seeked', { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(document.documentElement.getAttribute('data-sakutto-captions')).not.toBe('native');
    await vi.waitFor(() => {
      expect(document.querySelector('sakutto-captions')?.getAttribute('data-sakutto-caption')).toBe(
        fakeTranslateText('切符は北側の窓口で売っています', 'en'),
      );
    });
    expect(document.documentElement.getAttribute('data-sakutto-captions')).toBe('overlay');
    expect(sources.some((src) => src === 'ja')).toBe(true);
    expect(sources.every((src) => src === 'ja' || src === undefined)).toBe(true);
    session.stop();
  });

  it('re-requests and repaints an identical live ASR chunk after a native caption gap', async () => {
    document.body.innerHTML = `
      <div id="movie_player" class="html5-video-player ytp-live">
        <video id="player" class="html5-main-video"></video>
        <div class="ytp-caption-window-container" lang="en">
          <span class="ytp-caption-segment">Alpha beta</span>
        </div>
      </div>
      <script>
        var ytInitialPlayerResponse = {
          "videoDetails": { "videoId": "fixtureliveasrgap", "defaultAudioLanguage": "en", "isLive": true },
          "captions": { "playerCaptionsTracklistRenderer": { "captionTracks": [{
            "baseUrl": "/youtube-timedtext-asr.json",
            "languageCode": "en",
            "kind": "asr",
            "name": { "simpleText": "English (auto-generated)" },
            "vssId": "a.en"
          }] } }
        };
      </script>
    `;
    const video = document.querySelector('video');
    if (video) {
      stubMedia(video, { paused: false, width: 640, height: 360, currentTime: 0.4, duration: 120 });
    }
    const segment = document.querySelector('.ytp-caption-segment');
    let calls = 0;
    const counted: PageEngine = {
      async *translate(segments, options) {
        calls += 1;
        for (const part of segments) {
          yield {
            id: part.id,
            final: fakeTranslateText(part.text, options.tgt),
            engine: 'plamo',
          };
        }
      },
    };
    const session = new VideoCaptionSession(document, {
      engine: counted,
      labels,
      preferences: {
        enabled: true,
        targetLanguage: 'ja',
        form: 'polite',
        display: 'bilingual',
        tier: 'g',
      },
      readTrack: async () => '',
    });
    session.start();
    const host = document.querySelector('sakutto-captions');
    await vi.waitFor(() => {
      expect(host?.getAttribute('data-sakutto-caption')).toBe(
        fakeTranslateText('Alpha beta', 'ja'),
      );
    });
    expect(calls).toBe(1);

    // Native caption clears for longer than the hold window.
    if (segment) segment.textContent = '';
    if (video) video.currentTime = 3.6;
    video?.dispatchEvent(new Event('timeupdate', { bubbles: true }));
    window.dispatchEvent(new Event('timeupdate', { bubbles: true }));
    await vi.waitFor(() => {
      expect(host?.getAttribute('data-sakutto-caption')).toBeNull();
    });

    // The same chunk returns: the provisional path must look it up and paint again.
    if (segment) segment.textContent = 'Alpha beta';
    if (video) video.currentTime = 3.8;
    video?.dispatchEvent(new Event('timeupdate', { bubbles: true }));
    window.dispatchEvent(new Event('timeupdate', { bubbles: true }));
    await vi.waitFor(() => {
      expect(host?.getAttribute('data-sakutto-caption')).toBe(
        fakeTranslateText('Alpha beta', 'ja'),
      );
    });
    expect(calls).toBeGreaterThanOrEqual(1);
    session.stop();
  });

  it('never paints a bare ASR sound word as an original-only overlay line', async () => {
    document.body.innerHTML = `
      <div id="movie_player" class="html5-video-player ytp-live">
        <video id="player" class="html5-main-video"></video>
        <div class="ytp-caption-window-container" lang="en">
          <span class="ytp-caption-segment">music</span>
        </div>
      </div>
      <script>
        var ytInitialPlayerResponse = {
          "videoDetails": { "videoId": "fixtureliveasrsound", "defaultAudioLanguage": "en", "isLive": true },
          "captions": { "playerCaptionsTracklistRenderer": { "captionTracks": [{
            "baseUrl": "/youtube-timedtext-asr.json",
            "languageCode": "en",
            "kind": "asr",
            "name": { "simpleText": "English (auto-generated)" },
            "vssId": "a.en"
          }] } }
        };
      </script>
    `;
    const video = document.querySelector('video');
    if (video) {
      stubMedia(video, { paused: false, width: 640, height: 360, currentTime: 0.4, duration: 120 });
    }
    const segment = document.querySelector('.ytp-caption-segment');
    let calls = 0;
    const counted: PageEngine = {
      async *translate(segments, options) {
        calls += 1;
        for (const part of segments) {
          yield {
            id: part.id,
            final: fakeTranslateText(part.text, options.tgt),
            engine: 'plamo',
          };
        }
      },
    };
    const session = new VideoCaptionSession(document, {
      engine: counted,
      labels,
      preferences: {
        enabled: true,
        targetLanguage: 'ja',
        form: 'polite',
        display: 'bilingual',
        tier: 'g',
      },
      readTrack: async () => '',
    });
    session.start();

    for (const sound of ['music', '[Music]', '音楽']) {
      if (segment) segment.textContent = sound;
      video?.dispatchEvent(new Event('timeupdate', { bubbles: true }));
      window.dispatchEvent(new Event('timeupdate', { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 150));
      const host = document.querySelector('sakutto-captions');
      expect(host?.getAttribute('data-sakutto-caption') ?? '').toBe('');
      expect(host?.getAttribute('data-sakutto-original') ?? '').toBe('');
    }
    expect(calls).toBe(0);
    session.stop();
  });

  it('logs why native captions are shown when sakuttoCaptionDebug is on', async () => {
    window.localStorage.setItem('sakuttoCaptionDebug', '1');
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => undefined);
    document.body.innerHTML = `
      <div id="movie_player">
        <video id="player" class="html5-main-video"></video>
        <div class="ytp-caption-window-container" lang="ja">
          <span class="ytp-caption-segment">駅は夜明けに開きます</span>
        </div>
      </div>
      <script>
        var ytInitialPlayerResponse = {
          "videoDetails": { "videoId": "fixtureasrja2", "defaultAudioLanguage": "ja" },
          "captions": {
            "playerCaptionsTracklistRenderer": {
              "captionTracks": [{
                "baseUrl": "/youtube-timedtext-ja-asr.json?lang=ja&kind=asr",
                "languageCode": "a.ja",
                "kind": "asr",
                "name": { "simpleText": "Japanese (auto-generated)" },
                "vssId": "a.ja"
              }]
            }
          }
        };
      </script>
    `;
    const video = document.querySelector('video');
    if (video) {
      stubMedia(video, { paused: false, width: 640, height: 360, currentTime: 0.4, duration: 20 });
    }
    const sources: Array<string | undefined> = [];
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const session = new VideoCaptionSession(document, {
      engine: {
        async *translate(segments, options) {
          sources.push(options.src);
          await gate;
          for (const segment of segments) {
            yield {
              id: segment.id,
              final: fakeTranslateText(segment.text, options.tgt),
              engine: 'plamo',
            };
          }
        },
      },
      labels,
      preferences: {
        enabled: true,
        targetLanguage: 'en',
        form: 'polite',
        display: 'bilingual',
        tier: 'g',
      },
      readTrack: async () =>
        JSON.stringify({
          events: [{ tStartMs: 0, dDurationMs: 4000, segs: [{ utf8: '駅は夜明けに開きます' }] }],
        }),
    });
    session.start();
    await vi.waitFor(() => {
      expect(document.documentElement.getAttribute('data-sakutto-captions')).toBe('waiting');
    });
    expect(document.querySelector('style[data-sakutto="captions"]')).toBeNull();
    expect(debug.mock.calls.some((call) => call[1] === 'native')).toBe(true);
    const nativeCall = debug.mock.calls.find((call) => call[1] === 'native');
    expect(nativeCall?.[2]).toEqual(
      expect.objectContaining({
        reason: expect.stringMatching(/waiting|waiting-first/),
        target: 'en',
      }),
    );
    release?.();
    await vi.waitFor(() => {
      expect(document.querySelector('sakutto-captions')?.getAttribute('data-sakutto-caption')).toBe(
        fakeTranslateText('駅は夜明けに開きます', 'en'),
      );
    });
    expect(document.documentElement.getAttribute('data-sakutto-captions')).toBe('overlay');
    expect(sources).toContain('ja');
    expect(sources).not.toContain('a.ja');
    session.stop();
    debug.mockRestore();
    window.localStorage.removeItem('sakuttoCaptionDebug');
  });

  it('falls back to the original caption when a later cue translation fails', async () => {
    document.body.innerHTML = `
      <div id="movie_player">
        <video id="player" class="html5-main-video"></video>
        <div class="ytp-caption-window-container" lang="ja">
          <span class="ytp-caption-segment">駅は夜明けに開きます</span>
        </div>
      </div>
      <script>
        var ytInitialPlayerResponse = {
          "videoDetails": { "videoId": "fixtureasrja3", "defaultAudioLanguage": "ja" },
          "captions": {
            "playerCaptionsTracklistRenderer": {
              "captionTracks": [{
                "baseUrl": "/youtube-timedtext-ja-asr.json?lang=ja&kind=asr",
                "languageCode": "ja",
                "kind": "asr",
                "name": { "simpleText": "Japanese (auto-generated)" },
                "vssId": "a.ja"
              }]
            }
          }
        };
      </script>
    `;
    const video = document.querySelector('video');
    if (video) {
      stubMedia(video, { paused: false, width: 640, height: 360, currentTime: 0.4, duration: 20 });
    }
    let translations = 0;
    const session = new VideoCaptionSession(document, {
      engine: {
        async *translate(segments, options) {
          translations += 1;
          if (translations > 1) {
            yield { id: segments[0]?.id ?? 'failed', final: '', error: true, engine: 'plamo' };
            return;
          }
          for (const segment of segments) {
            yield {
              id: segment.id,
              final: fakeTranslateText(segment.text, options.tgt),
              engine: 'plamo',
            };
          }
        },
      },
      labels,
      preferences: {
        enabled: true,
        targetLanguage: 'en',
        form: 'polite',
        display: 'bilingual',
        tier: 'g',
      },
      readTrack: async () =>
        JSON.stringify({
          events: [
            { tStartMs: 0, dDurationMs: 2500, segs: [{ utf8: '駅は夜明けに開きます' }] },
            {
              tStartMs: 4200,
              dDurationMs: 2500,
              segs: [{ utf8: '赤い列車が2番線で待っています' }],
            },
          ],
        }),
    });
    session.start();
    await vi.waitFor(() => {
      expect(document.querySelector('sakutto-captions')?.getAttribute('data-sakutto-caption')).toBe(
        fakeTranslateText('駅は夜明けに開きます', 'en'),
      );
    });
    const segment = document.querySelector('.ytp-caption-segment');
    if (segment) segment.textContent = '赤い列車が2番線で待っています';
    if (video) video.currentTime = 4.5;
    video?.dispatchEvent(new Event('timeupdate', { bubbles: true }));
    window.dispatchEvent(new Event('timeupdate', { bubbles: true }));
    await vi.waitFor(() => {
      expect(document.documentElement.getAttribute('data-sakutto-captions')).toBe('waiting');
    });
    expect(
      document.querySelector('sakutto-captions')?.getAttribute('data-sakutto-caption'),
    ).toBeNull();
    expect(document.querySelector('style[data-sakutto="captions"]')).toBeNull();
    expect(document.querySelector('.ytp-caption-segment')?.textContent).toBe(
      '赤い列車が2番線で待っています',
    );
    session.stop();
  });

  it('clears the overlay after the hold cap during silence', async () => {
    document.body.innerHTML = `
      <div id="movie_player">
        <video id="player" class="html5-main-video"></video>
        <div class="ytp-caption-window-container" lang="ja">
          <span class="ytp-caption-segment">駅は夜明けに開きます</span>
        </div>
      </div>
      <script>
        var ytInitialPlayerResponse = {
          "videoDetails": { "videoId": "fixtureholdsilence", "defaultAudioLanguage": "ja" },
          "captions": {
            "playerCaptionsTracklistRenderer": {
              "captionTracks": [{
                "baseUrl": "/youtube-timedtext-ja.json?lang=ja",
                "languageCode": "ja",
                "name": { "simpleText": "Japanese" }
              }]
            }
          }
        };
      </script>
    `;
    const video = document.querySelector('video');
    if (video) {
      stubMedia(video, { paused: false, width: 640, height: 360, currentTime: 0.4, duration: 60 });
    }
    const session = new VideoCaptionSession(document, {
      engine,
      labels,
      preferences: {
        enabled: true,
        targetLanguage: 'en',
        form: 'polite',
        display: 'bilingual',
        tier: 'g',
      },
      readTrack: async () =>
        JSON.stringify({
          events: [{ tStartMs: 0, dDurationMs: 2000, segs: [{ utf8: '駅は夜明けに開きます' }] }],
        }),
    });
    session.start();
    await vi.waitFor(() => {
      expect(document.querySelector('sakutto-captions')?.getAttribute('data-sakutto-caption')).toBe(
        fakeTranslateText('駅は夜明けに開きます', 'en'),
      );
    });
    expect(document.documentElement.getAttribute('data-sakutto-captions')).toBe('overlay');

    if (video) video.currentTime = 2.5;
    video?.dispatchEvent(new Event('timeupdate', { bubbles: true }));
    window.dispatchEvent(new Event('timeupdate', { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(document.documentElement.getAttribute('data-sakutto-captions')).toBe('overlay');
    expect(document.querySelector('sakutto-captions')?.getAttribute('data-sakutto-caption')).toBe(
      fakeTranslateText('駅は夜明けに開きます', 'en'),
    );

    const afterCap = (2000 + CAPTION_HOLD_MAX_MS + 100) / 1000;
    if (video) video.currentTime = afterCap;
    video?.dispatchEvent(new Event('timeupdate', { bubbles: true }));
    window.dispatchEvent(new Event('timeupdate', { bubbles: true }));
    await vi.waitFor(() => {
      expect(document.documentElement.getAttribute('data-sakutto-captions')).toBe('waiting');
    });
    expect(
      document.querySelector('sakutto-captions')?.getAttribute('data-sakutto-caption'),
    ).toBeNull();
    expect(document.querySelector('style[data-sakutto="captions"]')).toBeNull();

    if (video) video.currentTime = 28;
    video?.dispatchEvent(new Event('timeupdate', { bubbles: true }));
    window.dispatchEvent(new Event('timeupdate', { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(document.documentElement.getAttribute('data-sakutto-captions')).toBe('waiting');
    expect(document.querySelector('style[data-sakutto="captions"]')).toBeNull();
    session.stop();
  });

  it('bridges a short gap, then shows the next original before translation', async () => {
    document.body.innerHTML = `
      <div id="movie_player">
        <video id="player" class="html5-main-video"></video>
        <div class="ytp-caption-window-container" lang="ja">
          <span class="ytp-caption-segment">駅は夜明けに開きます</span>
        </div>
      </div>
      <script>
        var ytInitialPlayerResponse = {
          "videoDetails": { "videoId": "fixtureholdgap", "defaultAudioLanguage": "ja" },
          "captions": {
            "playerCaptionsTracklistRenderer": {
              "captionTracks": [{
                "baseUrl": "/youtube-timedtext-ja.json?lang=ja",
                "languageCode": "ja",
                "name": { "simpleText": "Japanese" }
              }]
            }
          }
        };
      </script>
    `;
    const video = document.querySelector('video');
    if (video) {
      stubMedia(video, { paused: false, width: 640, height: 360, currentTime: 0.4, duration: 20 });
    }
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let translations = 0;
    const session = new VideoCaptionSession(document, {
      engine: {
        async *translate(segments, options) {
          translations += 1;
          if (translations > 1) await gate;
          for (const segment of segments) {
            yield {
              id: segment.id,
              final: fakeTranslateText(segment.text, options.tgt),
              engine: 'plamo',
            };
          }
        },
      },
      labels,
      preferences: {
        enabled: true,
        targetLanguage: 'en',
        form: 'polite',
        display: 'bilingual',
        tier: 'g',
      },
      readTrack: async () =>
        JSON.stringify({
          events: [
            { tStartMs: 0, dDurationMs: 2000, segs: [{ utf8: '駅は夜明けに開きます' }] },
            {
              tStartMs: 3200,
              dDurationMs: 2000,
              segs: [{ utf8: '赤い列車が2番線で待っています' }],
            },
          ],
        }),
    });
    session.start();
    await vi.waitFor(() => {
      expect(document.querySelector('sakutto-captions')?.getAttribute('data-sakutto-caption')).toBe(
        fakeTranslateText('駅は夜明けに開きます', 'en'),
      );
    });

    if (video) video.currentTime = 2.5;
    video?.dispatchEvent(new Event('timeupdate', { bubbles: true }));
    window.dispatchEvent(new Event('timeupdate', { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(document.documentElement.getAttribute('data-sakutto-captions')).toBe('overlay');
    expect(document.querySelector('sakutto-captions')?.getAttribute('data-sakutto-caption')).toBe(
      fakeTranslateText('駅は夜明けに開きます', 'en'),
    );
    expect(document.querySelector('style[data-sakutto="captions"]')).not.toBeNull();

    if (video) video.currentTime = 3.5;
    video?.dispatchEvent(new Event('timeupdate', { bubbles: true }));
    window.dispatchEvent(new Event('timeupdate', { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(document.documentElement.getAttribute('data-sakutto-captions')).toBe('overlay');
    expect(document.querySelector('sakutto-captions')?.getAttribute('data-sakutto-original')).toBe(
      '赤い列車が2番線で待っています',
    );
    expect(document.querySelector('sakutto-captions')?.hasAttribute('data-sakutto-caption')).toBe(
      false,
    );

    release?.();
    await vi.waitFor(() => {
      expect(document.querySelector('sakutto-captions')?.getAttribute('data-sakutto-caption')).toBe(
        fakeTranslateText('赤い列車が2番線で待っています', 'en'),
      );
    });
    expect(document.documentElement.getAttribute('data-sakutto-captions')).toBe('overlay');
    session.stop();
  });

  it('keeps a live overlay while the same DOM line stays on screen past the hold cap', async () => {
    document.body.innerHTML = `
      <div id="movie_player" class="html5-video-player ytp-live">
        <video id="player" class="html5-main-video"></video>
        <div class="ytp-caption-window-container" lang="ja">
          <span class="ytp-caption-segment">駅は夜明けに開きます</span>
        </div>
      </div>
      <script>
        var ytInitialPlayerResponse = {
          "videoDetails": { "videoId": "fixtureholdlive", "isLive": true, "defaultAudioLanguage": "ja" }
        };
      </script>
    `;
    const video = document.querySelector('video');
    if (video) {
      stubMedia(video, { paused: false, width: 640, height: 360, currentTime: 0.4, duration: 120 });
    }
    const session = new VideoCaptionSession(document, {
      engine,
      labels,
      preferences: {
        enabled: true,
        targetLanguage: 'en',
        form: 'polite',
        display: 'bilingual',
        tier: 'g',
      },
      readTrack: async () => '',
    });
    session.start();
    await vi.waitFor(
      () => {
        expect(
          document.querySelector('sakutto-captions')?.getAttribute('data-sakutto-caption'),
        ).toBe(fakeTranslateText('駅は夜明けに開きます', 'en'));
      },
      { timeout: 4000 },
    );
    expect(document.documentElement.getAttribute('data-sakutto-captions')).toBe('overlay');

    if (video) video.currentTime = 12;
    video?.dispatchEvent(new Event('timeupdate', { bubbles: true }));
    window.dispatchEvent(new Event('timeupdate', { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(document.documentElement.getAttribute('data-sakutto-captions')).toBe('overlay');
    expect(document.querySelector('sakutto-captions')?.getAttribute('data-sakutto-caption')).toBe(
      fakeTranslateText('駅は夜明けに開きます', 'en'),
    );
    expect(document.querySelector('style[data-sakutto="captions"]')).not.toBeNull();

    const segment = document.querySelector('.ytp-caption-segment');
    if (segment) segment.textContent = '';
    if (video) video.currentTime = 12.5;
    video?.dispatchEvent(new Event('timeupdate', { bubbles: true }));
    window.dispatchEvent(new Event('timeupdate', { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(document.documentElement.getAttribute('data-sakutto-captions')).toBe('overlay');

    if (video) video.currentTime = 12 + CAPTION_HOLD_MAX_MS / 1000 + 0.2;
    video?.dispatchEvent(new Event('timeupdate', { bubbles: true }));
    window.dispatchEvent(new Event('timeupdate', { bubbles: true }));
    await vi.waitFor(() => {
      expect(document.documentElement.getAttribute('data-sakutto-captions')).toBe('waiting');
    });
    expect(
      document.querySelector('sakutto-captions')?.getAttribute('data-sakutto-caption'),
    ).toBeNull();
    session.stop();
  });

  it('shows the next original while its translation is still in flight', async () => {
    document.body.innerHTML = `
      <div id="movie_player">
        <video id="player" class="html5-main-video"></video>
        <div class="ytp-caption-window-container" lang="ja">
          <span class="ytp-caption-segment">駅は夜明けに開きます</span>
        </div>
      </div>
      <script>
        var ytInitialPlayerResponse = {
          "videoDetails": { "videoId": "fixtureholdpending", "defaultAudioLanguage": "ja" },
          "captions": {
            "playerCaptionsTracklistRenderer": {
              "captionTracks": [{
                "baseUrl": "/youtube-timedtext-ja.json?lang=ja",
                "languageCode": "ja",
                "name": { "simpleText": "Japanese" }
              }]
            }
          }
        };
      </script>
    `;
    const video = document.querySelector('video');
    if (video) {
      stubMedia(video, { paused: false, width: 640, height: 360, currentTime: 0.4, duration: 40 });
    }
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let translations = 0;
    const session = new VideoCaptionSession(document, {
      engine: {
        async *translate(segments, options) {
          translations += 1;
          if (translations > 1) await gate;
          for (const segment of segments) {
            yield {
              id: segment.id,
              final: fakeTranslateText(segment.text, options.tgt),
              engine: 'plamo',
            };
          }
        },
      },
      labels,
      preferences: {
        enabled: true,
        targetLanguage: 'en',
        form: 'polite',
        display: 'bilingual',
        tier: 'g',
      },
      readTrack: async () =>
        JSON.stringify({
          events: [
            { tStartMs: 0, dDurationMs: 2000, segs: [{ utf8: '駅は夜明けに開きます' }] },
            {
              tStartMs: 4000,
              dDurationMs: 30_000,
              segs: [{ utf8: '赤い列車が2番線で待っています' }],
            },
          ],
        }),
    });
    session.start();
    await vi.waitFor(() => {
      expect(document.querySelector('sakutto-captions')?.getAttribute('data-sakutto-caption')).toBe(
        fakeTranslateText('駅は夜明けに開きます', 'en'),
      );
    });

    if (video) video.currentTime = 6.2;
    video?.dispatchEvent(new Event('timeupdate', { bubbles: true }));
    window.dispatchEvent(new Event('timeupdate', { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(document.documentElement.getAttribute('data-sakutto-captions')).toBe('overlay');
    expect(document.querySelector('sakutto-captions')?.getAttribute('data-sakutto-original')).toBe(
      '赤い列車が2番線で待っています',
    );
    expect(document.querySelector('sakutto-captions')?.hasAttribute('data-sakutto-caption')).toBe(
      false,
    );
    expect(document.querySelector('style[data-sakutto="captions"]')).not.toBeNull();

    release?.();
    await vi.waitFor(() => {
      expect(document.querySelector('sakutto-captions')?.getAttribute('data-sakutto-caption')).toBe(
        fakeTranslateText('赤い列車が2番線で待っています', 'en'),
      );
    });
    expect(document.documentElement.getAttribute('data-sakutto-captions')).toBe('overlay');
    session.stop();
  });

  it('does not flash native when an in-flight translation is aborted by seek', async () => {
    document.body.innerHTML = `
      <div id="movie_player">
        <video id="player" class="html5-main-video"></video>
        <div class="ytp-caption-window-container" lang="ja">
          <span class="ytp-caption-segment">駅は夜明けに開きます</span>
        </div>
      </div>
      <script>
        var ytInitialPlayerResponse = {
          "videoDetails": { "videoId": "fixtureholdabort", "defaultAudioLanguage": "ja" },
          "captions": {
            "playerCaptionsTracklistRenderer": {
              "captionTracks": [{
                "baseUrl": "/youtube-timedtext-ja.json?lang=ja",
                "languageCode": "ja",
                "name": { "simpleText": "Japanese" }
              }]
            }
          }
        };
      </script>
    `;
    const video = document.querySelector('video');
    if (video) {
      stubMedia(video, { paused: false, width: 640, height: 360, currentTime: 0.4, duration: 20 });
    }
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let translations = 0;
    const session = new VideoCaptionSession(document, {
      engine: {
        async *translate(segments, options) {
          translations += 1;
          if (translations > 1) await gate;
          for (const segment of segments) {
            yield {
              id: segment.id,
              final: fakeTranslateText(segment.text, options.tgt),
              engine: 'plamo',
            };
          }
        },
      },
      labels,
      preferences: {
        enabled: true,
        targetLanguage: 'en',
        form: 'polite',
        display: 'bilingual',
        tier: 'g',
      },
      readTrack: async () =>
        JSON.stringify({
          events: [
            { tStartMs: 0, dDurationMs: 4000, segs: [{ utf8: '駅は夜明けに開きます' }] },
            {
              tStartMs: 4000,
              dDurationMs: 4000,
              segs: [{ utf8: '赤い列車が2番線で待っています' }],
            },
          ],
        }),
    });
    session.start();
    await vi.waitFor(() => {
      expect(document.querySelector('sakutto-captions')?.getAttribute('data-sakutto-caption')).toBe(
        fakeTranslateText('駅は夜明けに開きます', 'en'),
      );
    });
    if (video) video.currentTime = 4.5;
    video?.dispatchEvent(new Event('timeupdate', { bubbles: true }));
    window.dispatchEvent(new Event('timeupdate', { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    window.dispatchEvent(new Event('seeking', { bubbles: true }));
    window.dispatchEvent(new Event('seeked', { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(document.documentElement.getAttribute('data-sakutto-captions')).toBe('overlay');
    expect(document.querySelector('sakutto-captions')?.getAttribute('data-sakutto-original')).toBe(
      '赤い列車が2番線で待っています',
    );
    expect(document.querySelector('sakutto-captions')?.hasAttribute('data-sakutto-caption')).toBe(
      false,
    );
    expect(document.querySelector('style[data-sakutto="captions"]')).not.toBeNull();
    release?.();
    session.stop();
  });

  it('drops a held line after a backward seek before that cue', async () => {
    document.body.innerHTML = `
      <div id="movie_player">
        <video id="player" class="html5-main-video"></video>
        <div class="ytp-caption-window-container" lang="ja">
          <span class="ytp-caption-segment">駅は夜明けに開きます</span>
        </div>
      </div>
      <script>
        var ytInitialPlayerResponse = {
          "videoDetails": { "videoId": "fixtureholdrewind", "defaultAudioLanguage": "ja" },
          "captions": {
            "playerCaptionsTracklistRenderer": {
              "captionTracks": [{
                "baseUrl": "/youtube-timedtext-ja.json?lang=ja",
                "languageCode": "ja",
                "name": { "simpleText": "Japanese" }
              }]
            }
          }
        };
      </script>
    `;
    const video = document.querySelector('video');
    if (video) {
      stubMedia(video, { paused: false, width: 640, height: 360, currentTime: 0.4, duration: 20 });
    }
    const session = new VideoCaptionSession(document, {
      engine,
      labels,
      preferences: {
        enabled: true,
        targetLanguage: 'en',
        form: 'polite',
        display: 'bilingual',
        tier: 'g',
      },
      readTrack: async () =>
        JSON.stringify({
          events: [
            { tStartMs: 0, dDurationMs: 3000, segs: [{ utf8: '駅は夜明けに開きます' }] },
            {
              tStartMs: 8000,
              dDurationMs: 3000,
              segs: [{ utf8: '赤い列車が2番線で待っています' }],
            },
          ],
        }),
    });
    session.start();
    await vi.waitFor(() => {
      expect(document.querySelector('sakutto-captions')?.getAttribute('data-sakutto-caption')).toBe(
        fakeTranslateText('駅は夜明けに開きます', 'en'),
      );
    });
    if (video) video.currentTime = 8.4;
    video?.dispatchEvent(new Event('timeupdate', { bubbles: true }));
    window.dispatchEvent(new Event('timeupdate', { bubbles: true }));
    await vi.waitFor(() => {
      expect(document.querySelector('sakutto-captions')?.getAttribute('data-sakutto-caption')).toBe(
        fakeTranslateText('赤い列車が2番線で待っています', 'en'),
      );
    });

    if (video) video.currentTime = 0.4;
    window.dispatchEvent(new Event('seeking', { bubbles: true }));
    window.dispatchEvent(new Event('seeked', { bubbles: true }));
    await vi.waitFor(() => {
      expect(document.querySelector('sakutto-captions')?.getAttribute('data-sakutto-caption')).toBe(
        fakeTranslateText('駅は夜明けに開きます', 'en'),
      );
    });
    expect(
      document.querySelector('sakutto-captions')?.getAttribute('data-sakutto-caption'),
    ).not.toBe(fakeTranslateText('赤い列車が2番線で待っています', 'en'));
    session.stop();
  });

  it('translates the playhead cue before nearby or prefetch lines', async () => {
    const events: Array<{ tStartMs: number; dDurationMs: number; segs: Array<{ utf8: string }> }> =
      [];
    const lines = [
      'The station opens at dawn.',
      'A red train waits at platform two.',
      'Tickets are sold at the north window.',
      'The clock above the gate reads noon.',
      'Passengers wait on the second platform.',
    ];
    for (const [index, text] of lines.entries()) {
      events.push({ tStartMs: index * 2000, dDurationMs: 2000, segs: [{ utf8: text }] });
    }
    document.body.innerHTML = `
      <div id="movie_player">
        <video id="player" class="html5-main-video"></video>
        <div class="ytp-caption-window-container">
          <span class="ytp-caption-segment">${lines[0]}</span>
        </div>
      </div>
      <script>
        var ytInitialPlayerResponse = {
          "captions": {
            "playerCaptionsTracklistRenderer": {
              "captionTracks": [{
                "baseUrl": "/youtube-timedtext.json",
                "languageCode": "en",
                "name": { "simpleText": "English" }
              }]
            }
          }
        };
      </script>
    `;
    const video = document.querySelector('video');
    if (video) video.currentTime = 0.4;
    const started: Array<{ text: string; priority: number; at: number }> = [];
    const origin = Date.now();
    let chain = Promise.resolve();
    const serial: PageEngine = {
      async *translate(segments, options) {
        const text = segments[0]?.text ?? '';
        const run = chain.then(async () => {
          started.push({ text, priority: options.priority, at: Date.now() - origin });
          await new Promise((resolve) => setTimeout(resolve, 40));
        });
        chain = run.then(
          () => undefined,
          () => undefined,
        );
        await run;
        for (const segment of segments) {
          yield {
            id: segment.id,
            final: fakeTranslateText(segment.text, options.tgt),
            engine: 'plamo',
          };
        }
      },
    };
    const session = new VideoCaptionSession(document, {
      engine: serial,
      labels,
      preferences: {
        enabled: true,
        targetLanguage: 'ja',
        form: 'polite',
        display: 'bilingual',
        tier: 'g',
      },
      readTrack: async () => JSON.stringify({ events }),
    });
    session.start();
    await vi.waitFor(() => {
      expect(
        document.querySelector('sakutto-captions')?.getAttribute('data-sakutto-original'),
      ).toBe(lines[0]);
    });
    const firstTranslatedAt = Date.now() - origin;
    expect(started[0]?.text).toBe(lines[0]);
    expect(started[0]?.priority).toBe(CAPTION_PLAYHEAD_PRIORITY);
    expect(started.filter((entry) => entry.text === lines[0])).toHaveLength(1);
    await vi.waitFor(() => {
      expect(
        started.some(
          (entry) => entry.text === lines[1] && entry.priority === CAPTION_LIVE_PRIORITY,
        ),
      ).toBe(true);
      expect(started.some((entry) => entry.priority === CAPTION_PREFETCH_PRIORITY)).toBe(true);
    });
    expect(
      started.findIndex((entry) => entry.priority === CAPTION_PREFETCH_PRIORITY),
    ).toBeGreaterThan(0);
    expect(firstTranslatedAt).toBeLessThan(400);
    session.stop();
  });

  it('paints the destination cue after seeking beyond the VOD prefetch window', async () => {
    const firstWords = [
      'alpha',
      'bravo',
      'charlie',
      'delta',
      'echo',
      'foxtrot',
      'golf',
      'hotel',
      'india',
      'juliet',
    ];
    const secondWords = [
      'station',
      'platform',
      'window',
      'garden',
      'market',
      'bridge',
      'tunnel',
      'library',
      'museum',
      'harbor',
    ];
    const lines = Array.from(
      { length: 40 },
      (_, index) =>
        `${firstWords[index % firstWords.length]} ${
          secondWords[Math.floor(index / firstWords.length) % secondWords.length]
        } cue speaks here today.`,
    );
    const events = lines.map((text, index) => ({
      tStartMs: index * 4_000,
      dDurationMs: 2_000,
      segs: [{ utf8: text, tOffsetMs: 0 }],
    }));
    document.body.innerHTML = `
      <div id="movie_player">
        <video id="player" class="html5-main-video"></video>
        <div class="ytp-caption-window-container">
          <span class="ytp-caption-segment">${lines[0]}</span>
        </div>
      </div>
      <script>
        var ytInitialPlayerResponse = {
          "captions": {
            "playerCaptionsTracklistRenderer": {
              "captionTracks": [{
                "baseUrl": "/youtube-timedtext.json",
                "languageCode": "en",
                "name": { "simpleText": "English" }
              }]
            }
          }
        };
      </script>
    `;
    const video = document.querySelector('video');
    if (video) {
      Object.defineProperty(video, 'paused', { configurable: true, get: () => false });
      video.currentTime = 0.4;
    }

    const started: string[] = [];
    const delayed: PageEngine = {
      async *translate(segments, options) {
        const text = segments[0]?.text ?? '';
        started.push(text);
        await new Promise((resolve) => setTimeout(resolve, 40));
        for (const segment of segments) {
          yield {
            id: segment.id,
            final: fakeTranslateText(segment.text, options.tgt),
            engine: 'plamo',
          };
        }
      },
    };
    const session = new VideoCaptionSession(document, {
      engine: delayed,
      labels,
      preferences: {
        enabled: true,
        targetLanguage: 'ja',
        form: 'polite',
        display: 'bilingual',
        tier: 'g',
      },
      readTrack: async () => JSON.stringify({ events }),
    });
    session.start();
    const host = () => document.querySelector('sakutto-captions');
    await vi.waitFor(() => {
      expect(host()?.getAttribute('data-sakutto-original')).toBe(lines[0]);
    });

    // This destination is far outside the prefetch window from the initial playhead,
    // so its translation only starts when the seek reconciles the VOD scheduler.
    const destinationIndex = 20;
    const destination = lines[destinationIndex] ?? '';
    if (video) video.currentTime = destinationIndex * 4 + 0.4;
    window.dispatchEvent(new Event('seeking', { bubbles: true }));
    window.dispatchEvent(new Event('seeked', { bubbles: true }));

    await vi.waitFor(() => {
      expect(host()?.getAttribute('data-sakutto-original')).toBe(destination);
      expect(host()?.getAttribute('data-sakutto-caption')).toBe(
        fakeTranslateText(destination, 'ja'),
      );
    });
    expect(started).toContain(destination);
    session.stop();
  });

  it('keeps the destination caption when seeked arrives after the seek paint', async () => {
    const lines = Array.from(
      { length: 40 },
      (_, index) => `seek settle line ${index} speaks here today.`,
    );
    document.body.innerHTML = `
      <div id="movie_player">
        <video id="player" class="html5-main-video"></video>
        <div class="ytp-caption-window-container">
          <span class="ytp-caption-segment">${lines[0]}</span>
        </div>
      </div>
      <script>
        var ytInitialPlayerResponse = {
          "captions": {
            "playerCaptionsTracklistRenderer": {
              "captionTracks": [{
                "baseUrl": "/youtube-timedtext.json",
                "languageCode": "en",
                "name": { "simpleText": "English" }
              }]
            }
          }
        };
      </script>
    `;
    const video = document.querySelector('video');
    if (!video) throw new Error('video');
    Object.defineProperty(video, 'paused', { configurable: true, get: () => false });
    video.currentTime = 0.4;
    const paced: PageEngine = {
      async *translate(segments, options) {
        // Longer than the 64 ms seek paint: the destination is still in flight
        // when the browser's seeked event lands.
        await new Promise((resolve) => setTimeout(resolve, 300));
        for (const segment of segments) {
          yield {
            id: segment.id,
            final: fakeTranslateText(segment.text, options.tgt),
            engine: 'plamo',
          };
        }
      },
    };
    const session = new VideoCaptionSession(document, {
      engine: paced,
      labels,
      preferences: {
        enabled: true,
        targetLanguage: 'ja',
        form: 'polite',
        display: 'bilingual',
        tier: 'g',
      },
      readTrack: async () =>
        JSON.stringify({
          events: lines.map((text, index) => ({
            tStartMs: index * 4_000,
            dDurationMs: 2_000,
            segs: [{ utf8: text, tOffsetMs: 0 }],
          })),
        }),
    });
    session.start();
    const host = () => document.querySelector('sakutto-captions');
    await vi.waitFor(
      () => {
        expect(host()?.getAttribute('data-sakutto-caption')).toBe(
          fakeTranslateText(lines[0] ?? '', 'ja'),
        );
      },
      { timeout: 2_000 },
    );

    const destinationIndex = 20;
    const destination = lines[destinationIndex] ?? '';
    video.currentTime = destinationIndex * 4 + 0.4;
    window.dispatchEvent(new Event('seeking', { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 120));
    window.dispatchEvent(new Event('seeked', { bubbles: true }));

    await vi.waitFor(
      () => {
        expect(host()?.getAttribute('data-sakutto-original')).toBe(destination);
        expect(host()?.getAttribute('data-sakutto-caption')).toBe(
          fakeTranslateText(destination, 'ja'),
        );
      },
      { timeout: 3_000 },
    );
    session.stop();
  });

  it('paints the seek destination while the video is paused', async () => {
    const lines = Array.from(
      { length: 40 },
      (_, index) => `paused seek line ${index} speaks here today.`,
    );
    document.body.innerHTML = `
      <div id="movie_player">
        <video id="player" class="html5-main-video"></video>
        <div class="ytp-caption-window-container">
          <span class="ytp-caption-segment">${lines[0]}</span>
        </div>
      </div>
      <script>
        var ytInitialPlayerResponse = {
          "captions": {
            "playerCaptionsTracklistRenderer": {
              "captionTracks": [{
                "baseUrl": "/youtube-timedtext.json",
                "languageCode": "en",
                "name": { "simpleText": "English" }
              }]
            }
          }
        };
      </script>
    `;
    const video = document.querySelector('video');
    if (!video) throw new Error('video');
    const media = { paused: false, currentTime: 0.4 };
    stubMedia(video, { paused: false, width: 640, height: 360, currentTime: 0.4 });
    Object.defineProperty(video, 'paused', { configurable: true, get: () => media.paused });
    Object.defineProperty(video, 'currentTime', {
      configurable: true,
      get: () => media.currentTime,
      set: (value: number) => {
        media.currentTime = value;
      },
    });
    const session = new VideoCaptionSession(document, {
      engine,
      labels,
      preferences: {
        enabled: true,
        targetLanguage: 'ja',
        form: 'polite',
        display: 'bilingual',
        tier: 'g',
      },
      readTrack: async () =>
        JSON.stringify({
          events: lines.map((text, index) => ({
            tStartMs: index * 4_000,
            dDurationMs: 2_000,
            segs: [{ utf8: text, tOffsetMs: 0 }],
          })),
        }),
    });
    session.start();
    const host = () => document.querySelector('sakutto-captions');
    await vi.waitFor(() => {
      expect(host()?.getAttribute('data-sakutto-caption')).toBe(
        fakeTranslateText(lines[0] ?? '', 'ja'),
      );
    });

    media.paused = true;
    const destinationIndex = 20;
    const destination = lines[destinationIndex] ?? '';
    media.currentTime = destinationIndex * 4 + 0.4;
    window.dispatchEvent(new Event('seeking', { bubbles: true }));
    window.dispatchEvent(new Event('seeked', { bubbles: true }));

    await vi.waitFor(
      () => {
        expect(host()?.getAttribute('data-sakutto-original')).toBe(destination);
        expect(host()?.getAttribute('data-sakutto-caption')).toBe(
          fakeTranslateText(destination, 'ja'),
        );
      },
      { timeout: 3_000 },
    );
    expect(media.paused).toBe(true);
    session.stop();
  });

  it('keeps overlay type at YouTube size when the video rect collapses', async () => {
    document.body.innerHTML = `
      <div id="movie_player" class="html5-video-player">
        <video id="player" class="html5-main-video"></video>
        <div class="ytp-caption-window-container">
          <span class="ytp-caption-segment">The station opens at dawn.</span>
        </div>
      </div>
      <script>
        var ytInitialPlayerResponse = {
          "captions": {
            "playerCaptionsTracklistRenderer": {
              "captionTracks": [{
                "baseUrl": "/youtube-timedtext.json",
                "languageCode": "en",
                "name": { "simpleText": "English" }
              }]
            }
          }
        };
      </script>
    `;
    const video = document.querySelector('video');
    if (!video) throw new Error('video');
    const box = { width: 960, height: 540 };
    stubMedia(video, { paused: false, width: box.width, height: box.height, currentTime: 0.4 });
    video.getBoundingClientRect = () =>
      ({
        x: 0,
        y: 0,
        left: 0,
        top: 0,
        right: box.width,
        bottom: box.height,
        width: box.width,
        height: box.height,
        toJSON() {
          return {};
        },
      }) as DOMRect;
    const session = new VideoCaptionSession(document, {
      engine,
      labels,
      preferences: {
        enabled: true,
        targetLanguage: 'ja',
        form: 'polite',
        display: 'bilingual',
        tier: 'g',
      },
      readTrack: async () => JSON.stringify(TIMEDTEXT),
    });
    session.start();
    await vi.waitFor(() => {
      expect(document.querySelector('sakutto-captions')?.getAttribute('data-sakutto-caption')).toBe(
        fakeTranslateText('The station opens at dawn.', 'ja'),
      );
    });
    const host = document.querySelector('sakutto-captions') as HTMLElement;
    const settled = Number.parseFloat(host.style.getPropertyValue('--sakutto-caption-size'));
    expect(settled).toBeGreaterThanOrEqual(CAPTION_FONT_MIN_PX);
    box.width = 0;
    box.height = 0;
    video.dispatchEvent(new Event('timeupdate', { bubbles: true }));
    await vi.waitFor(() => {
      const next = Number.parseFloat(host.style.getPropertyValue('--sakutto-caption-size'));
      expect(next).toBe(settled);
    });
    expect(
      Number.parseFloat(host.style.getPropertyValue('--sakutto-caption-size')),
    ).toBeGreaterThanOrEqual(CAPTION_FONT_MIN_PX);
    session.stop();
  });

  it('loads X captions from an HLS subtitle playlist without a track element', async () => {
    const { Window } = await import('happy-dom');
    const view = new Window({ url: 'https://x.com/i/status/1' });
    const doc = view.document;
    doc.body.innerHTML = `
      <div data-testid="videoPlayer" style="overflow: hidden; transform: translateZ(0)">
        <video id="playing">
          <source src="https://video.twimg.com/amplify_video/1/pl/playlist.m3u8" />
        </video>
      </div>
    `;
    const playing = doc.querySelector('#playing') as unknown as HTMLVideoElement;
    stubMedia(playing, { paused: false, width: 640, height: 360, currentTime: 0.4 });
    const session = new VideoCaptionSession(doc as unknown as Document, {
      engine,
      labels,
      preferences: {
        enabled: true,
        targetLanguage: 'ja',
        form: 'polite',
        display: 'bilingual',
        tier: 'g',
      },
      readTrack: async (url) => {
        if (url.endsWith('playlist.m3u8')) {
          return `#EXTM3U
#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="English",LANGUAGE="en",DEFAULT=YES,URI="en.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=800000,SUBTITLES="subs"
video.m3u8
`;
        }
        if (url.endsWith('en.m3u8')) {
          return `#EXTM3U
#EXTINF:10,
https://video.twimg.com/subtitles/en.vtt
`;
        }
        if (url.endsWith('en.vtt')) {
          return `WEBVTT

00:00:00.000 --> 00:00:02.000
The station opens at dawn.
`;
        }
        return '';
      },
    });
    session.start();
    await vi.waitFor(() => {
      expect(doc.querySelector('sakutto-captions')?.getAttribute('data-sakutto-original')).toBe(
        'The station opens at dawn.',
      );
    });
    const host = doc.querySelector('sakutto-captions') as unknown as HTMLElement;
    expect(host.parentElement?.getAttribute('data-testid')).toBe('videoPlayer');
    expect(host.style.position).toBe('absolute');
    session.stop();
    view.close();
  });

  it('does not disable an X textTrack and does not stamp native caption nodes', async () => {
    const { Window } = await import('happy-dom');
    const view = new Window({ url: 'https://x.com/i/status/1' });
    const doc = view.document;
    doc.body.innerHTML = `
      <div data-testid="videoPlayer">
        <video id="playing">
          <track kind="subtitles" src="https://video.twimg.com/subtitles/fixture.vtt" srclang="en" default />
        </video>
        <div class="native-caption" aria-live="polite" data-sakutto="x-native">The station opens at dawn.</div>
      </div>
    `;
    const playing = doc.querySelector('#playing') as unknown as HTMLVideoElement;
    stubMedia(playing, { paused: false, width: 320, height: 180, currentTime: 0.4 });
    const track = playing.textTracks[0];
    if (track) track.mode = 'showing';
    const session = new VideoCaptionSession(doc as unknown as Document, {
      engine,
      labels,
      preferences: {
        enabled: true,
        targetLanguage: 'ja',
        form: 'polite',
        display: 'bilingual',
        tier: 'g',
      },
      readTrack: async () => `WEBVTT

00:00:00.000 --> 00:00:02.000
The station opens at dawn.
`,
    });
    session.start();
    await vi.waitFor(() => {
      expect(doc.querySelector('sakutto-captions')?.getAttribute('data-sakutto-caption')).toMatch(
        /§ja§The station opens at dawn/,
      );
    });
    expect(playing.textTracks[0]?.mode).toBe('showing');
    expect(
      doc.querySelector('[data-sakutto="x-native"]')?.getAttribute('data-sakutto-native-caption'),
    ).toBeNull();
    session.stop();
    view.close();
  });

  it('on X seek aborts in-flight work, keeps cache, and keeps the overlay until the new playhead cue is ready', async () => {
    const { Window } = await import('happy-dom');
    const view = new Window({ url: 'https://x.com/i/status/1' });
    const doc = view.document;
    doc.body.innerHTML = `
      <div data-testid="videoPlayer">
        <video id="playing">
          <track kind="subtitles" src="https://video.twimg.com/subtitles/fixture.vtt" srclang="en" />
        </video>
        <div class="native-caption" aria-live="polite"></div>
      </div>
    `;
    const playing = doc.querySelector('#playing') as unknown as HTMLVideoElement;
    const media = { paused: false, currentTime: 0.4 };
    stubMedia(playing, { paused: false, width: 320, height: 180, currentTime: 0.4 });
    Object.defineProperty(playing, 'currentTime', {
      configurable: true,
      get: () => media.currentTime,
      set: (value: number) => {
        media.currentTime = value;
      },
    });
    let delayMs = 120;
    const paced: PageEngine = {
      async *translate(segments, options) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        for (const segment of segments) {
          yield {
            id: segment.id,
            final: fakeTranslateText(segment.text, options.tgt),
            engine: 'plamo',
          };
        }
      },
    };
    const session = new VideoCaptionSession(doc as unknown as Document, {
      engine: paced,
      labels,
      preferences: {
        enabled: true,
        targetLanguage: 'ja',
        form: 'polite',
        display: 'bilingual',
        tier: 'g',
      },
      readTrack: async () => `WEBVTT

00:00:00.000 --> 00:00:02.000
The station opens at dawn.

00:00:03.000 --> 00:00:06.000
A red train waits at platform two.
`,
    });
    session.start();
    await vi.waitFor(() => {
      expect(doc.querySelector('sakutto-captions')?.getAttribute('data-sakutto-caption')).toBe(
        fakeTranslateText('The station opens at dawn.', 'ja'),
      );
    });
    media.currentTime = 3.2;
    delayMs = 200;
    (view as unknown as { dispatchEvent(event: unknown): boolean }).dispatchEvent(
      new view.Event('seeked', { bubbles: true }),
    );
    (view as unknown as { dispatchEvent(event: unknown): boolean }).dispatchEvent(
      new view.Event('seeked', { bubbles: true }),
    );
    await vi.waitFor(() => {
      expect(doc.documentElement.getAttribute('data-sakutto-captions')).toBe('overlay');
    });
    expect(doc.querySelector('sakutto-captions')?.getAttribute('data-sakutto-original')).toBe(
      'The station opens at dawn.',
    );
    await vi.waitFor(
      () => {
        expect(doc.querySelector('sakutto-captions')?.getAttribute('data-sakutto-original')).toBe(
          'A red train waits at platform two.',
        );
      },
      { timeout: 3_000 },
    );
    expect(doc.documentElement.getAttribute('data-sakutto-captions')).toBe('overlay');
    session.stop();
    view.close();
  });

  it('starts X translation from the native DOM line when the timeline is empty', async () => {
    const { Window } = await import('happy-dom');
    const view = new Window({ url: 'https://x.com/i/status/1' });
    const doc = view.document;
    doc.body.innerHTML = `
      <div data-testid="videoPlayer">
        <video id="playing"></video>
        <div class="native-caption" aria-live="polite" style="position:absolute;color:#fff;text-shadow:0 0 2px #000">
          The station opens at dawn.
        </div>
      </div>
    `;
    const playing = doc.querySelector('#playing') as unknown as HTMLVideoElement;
    stubMedia(playing, { paused: false, width: 320, height: 180, currentTime: 0.4 });
    const session = new VideoCaptionSession(doc as unknown as Document, {
      engine,
      labels,
      preferences: {
        enabled: true,
        targetLanguage: 'ja',
        form: 'polite',
        display: 'bilingual',
        tier: 'g',
      },
      readTrack: async () => {
        throw new Error('twimg cors');
      },
    });
    session.start();
    await vi.waitFor(() => {
      expect(doc.querySelector('sakutto-captions')?.getAttribute('data-sakutto-original')).toBe(
        'The station opens at dawn.',
      );
    });
    expect(doc.querySelector('sakutto-captions')?.getAttribute('data-sakutto-caption')).toMatch(
      /§ja§The station opens at dawn/,
    );
    session.stop();
    view.close();
  });

  it('does not passthrough an empty ja-language X track when the native line is English', async () => {
    const { Window } = await import('happy-dom');
    const view = new Window({ url: 'https://x.com/i/status/1' });
    const doc = view.document;
    doc.body.innerHTML = `
      <div data-testid="videoPlayer">
        <video id="playing">
          <track kind="subtitles" srclang="ja" src="https://video.twimg.com/subtitles/fixture.vtt" />
        </video>
        <div class="native-caption" aria-live="polite">The station opens at dawn.</div>
      </div>
    `;
    const playing = doc.querySelector('#playing') as unknown as HTMLVideoElement;
    stubMedia(playing, { paused: false, width: 320, height: 180, currentTime: 0.4 });
    const session = new VideoCaptionSession(doc as unknown as Document, {
      engine,
      labels,
      preferences: {
        enabled: true,
        targetLanguage: 'ja',
        form: 'polite',
        display: 'bilingual',
        tier: 'g',
      },
      readTrack: async () => {
        throw new Error('twimg cors');
      },
    });
    session.start();
    await vi.waitFor(() => {
      expect(doc.querySelector('sakutto-captions')?.getAttribute('data-sakutto-caption')).toMatch(
        /§ja§The station opens at dawn/,
      );
    });
    expect(doc.documentElement.getAttribute('data-sakutto-captions')).not.toBe('native');
    session.stop();
    view.close();
  });

  it('re-syncs X translation from the native line after seek when cues miss the playhead', async () => {
    const { Window } = await import('happy-dom');
    const view = new Window({ url: 'https://x.com/i/status/1' });
    const doc = view.document;
    doc.body.innerHTML = `
      <div data-testid="videoPlayer">
        <video id="playing"></video>
        <div class="native-caption" aria-live="polite">The station opens at dawn.</div>
      </div>
    `;
    const playing = doc.querySelector('#playing') as unknown as HTMLVideoElement;
    const native = doc.querySelector('.native-caption') as unknown as HTMLElement;
    const media = { paused: false, currentTime: 0.4 };
    stubMedia(playing, { paused: false, width: 320, height: 180, currentTime: 0.4 });
    Object.defineProperty(playing, 'currentTime', {
      configurable: true,
      get: () => media.currentTime,
      set: (value: number) => {
        media.currentTime = value;
      },
    });
    const session = new VideoCaptionSession(doc as unknown as Document, {
      engine,
      labels,
      preferences: {
        enabled: true,
        targetLanguage: 'ja',
        form: 'polite',
        display: 'bilingual',
        tier: 'g',
      },
      readTrack: async () => {
        throw new Error('twimg cors');
      },
    });
    session.start();
    await vi.waitFor(() => {
      expect(doc.querySelector('sakutto-captions')?.getAttribute('data-sakutto-original')).toBe(
        'The station opens at dawn.',
      );
    });
    media.currentTime = 4;
    native.textContent = 'A red train waits at platform two.';
    (view as unknown as { dispatchEvent(event: unknown): boolean }).dispatchEvent(
      new view.Event('seeked', { bubbles: true }),
    );
    await vi.waitFor(() => {
      expect(doc.querySelector('sakutto-captions')?.getAttribute('data-sakutto-original')).toBe(
        'A red train waits at platform two.',
      );
    });
    expect(doc.querySelector('sakutto-captions')?.getAttribute('data-sakutto-caption')).toMatch(
      /§ja§A red train waits at platform two/,
    );
    session.stop();
    view.close();
  });

  it('stops polling an X video that never publishes captions', async () => {
    const { Window } = await import('happy-dom');
    const view = new Window({ url: 'https://x.com/i/status/silent' });
    const doc = view.document;
    doc.body.innerHTML = `
      <div data-testid="videoPlayer">
        <video id="playing" src="https://video.twimg.com/silent.mp4"></video>
      </div>
    `;
    const playing = doc.querySelector('#playing') as unknown as HTMLVideoElement;
    stubMedia(playing, { paused: false, width: 320, height: 180, currentTime: 0.4 });
    const polls: Array<() => void> = [];
    const originalSetInterval = view.setInterval.bind(view);
    view.setInterval = ((handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
      if (typeof handler !== 'function') {
        return originalSetInterval(() => undefined, timeout, ...args);
      }
      if (timeout === X_EMPTY_TRACK_POLL_MS) polls.push(handler as () => void);
      return originalSetInterval(handler, timeout, ...args);
    }) as typeof view.setInterval;

    const proto = VideoCaptionSession.prototype as unknown as {
      loadTrack(video: HTMLVideoElement): Promise<void>;
    };
    const originalLoad = proto.loadTrack;
    let loads = 0;
    proto.loadTrack = async function loadTrack(this: VideoCaptionSession, video: HTMLVideoElement) {
      loads += 1;
      return originalLoad.call(this, video);
    };

    const session = new VideoCaptionSession(doc as unknown as Document, {
      engine,
      labels,
      preferences: {
        enabled: true,
        targetLanguage: 'ja',
        form: 'polite',
        display: 'bilingual',
        tier: 'g',
      },
      readTrack: async () => '',
    });
    try {
      session.start();
      await vi.waitFor(() => expect(loads).toBeGreaterThan(0));
      const afterStart = loads;
      const poll = polls[0];
      if (!poll) throw new Error('missing empty-track poll');
      for (let attempt = 0; attempt < X_EMPTY_TRACK_MAX_ATTEMPTS + 8; attempt += 1) {
        poll();
        await Promise.resolve();
      }
      const afterPoll = loads;
      expect(afterPoll - afterStart).toBeLessThanOrEqual(X_EMPTY_TRACK_MAX_ATTEMPTS);
      poll();
      await Promise.resolve();
      expect(loads).toBe(afterPoll);
    } finally {
      proto.loadTrack = originalLoad;
      session.stop();
      view.close();
    }
  });

  it('stops polling a YouTube video whose player response never publishes captions', async () => {
    const { view, doc, poll } = await youtubeTestWindow('neverpot0001', true);
    const proto = VideoCaptionSession.prototype as unknown as {
      loadTrack(video: HTMLVideoElement): Promise<void>;
    };
    const originalLoad = proto.loadTrack;
    let loads = 0;
    proto.loadTrack = async function loadTrack(this: VideoCaptionSession, video: HTMLVideoElement) {
      loads += 1;
      return originalLoad.call(this, video);
    };

    const session = new VideoCaptionSession(doc as unknown as Document, {
      engine,
      labels,
      preferences: captionPreferences(),
      readPlayerResponse: async () =>
        youtubePlayerResponse('neverpot0001', '/youtube-timedtext.json?v=neverpot0001'),
      readTrack: async () => '',
    });
    try {
      session.start();
      await vi.waitFor(() => expect(loads).toBeGreaterThan(0));
      const afterStart = loads;
      for (let attempt = 0; attempt < YOUTUBE_EMPTY_TRACK_MAX_ATTEMPTS + 8; attempt += 1) {
        poll.run();
        await Promise.resolve();
      }
      const afterPoll = loads;
      expect(afterPoll - afterStart).toBeGreaterThan(0);
      expect(afterPoll - afterStart).toBeLessThanOrEqual(YOUTUBE_EMPTY_TRACK_MAX_ATTEMPTS);
      poll.run();
      await Promise.resolve();
      expect(loads).toBe(afterPoll);
    } finally {
      proto.loadTrack = originalLoad;
      session.stop();
      poll.restore();
      view.close();
    }
  });

  it('restarts the YouTube empty-track poll budget after navigation', async () => {
    const { view, doc, poll } = await youtubeTestWindow('navreset001', true);
    const proto = VideoCaptionSession.prototype as unknown as {
      loadTrack(video: HTMLVideoElement): Promise<void>;
    };
    const originalLoad = proto.loadTrack;
    let loads = 0;
    proto.loadTrack = async function loadTrack(this: VideoCaptionSession, video: HTMLVideoElement) {
      loads += 1;
      return originalLoad.call(this, video);
    };

    const session = new VideoCaptionSession(doc as unknown as Document, {
      engine,
      labels,
      preferences: captionPreferences(),
      readPlayerResponse: async () =>
        youtubePlayerResponse('navreset001', '/youtube-timedtext.json?v=navreset001'),
      readTrack: async () => '',
    });
    try {
      session.start();
      await vi.waitFor(() => expect(loads).toBeGreaterThan(0));
      const afterStart = loads;
      for (let attempt = 0; attempt < YOUTUBE_EMPTY_TRACK_MAX_ATTEMPTS + 4; attempt += 1) {
        poll.run();
        await Promise.resolve();
      }
      const exhausted = loads;
      expect(exhausted - afterStart).toBeLessThanOrEqual(YOUTUBE_EMPTY_TRACK_MAX_ATTEMPTS);
      poll.run();
      await Promise.resolve();
      expect(loads).toBe(exhausted);

      doc.dispatchEvent(new view.Event('yt-navigate-finish'));
      await vi.waitFor(() => expect(loads).toBeGreaterThan(exhausted));

      const afterNavigate = loads;
      poll.run();
      await Promise.resolve();
      expect(loads).toBe(afterNavigate + 1);
    } finally {
      proto.loadTrack = originalLoad;
      session.stop();
      poll.restore();
      view.close();
    }
  });

  it('discovers a late pot URL after the old timedtext URL is exhausted', async () => {
    const { view, doc, video, poll } = await youtubeTestWindow('latepot0001', true);
    video.currentTime = 0.4;
    let now = 0;
    let late = false;
    const urls: string[] = [];
    const session = new VideoCaptionSession(doc as unknown as Document, {
      engine,
      labels,
      preferences: captionPreferences(),
      now: () => now,
      readPlayerResponse: async () =>
        youtubePlayerResponse(
          'latepot0001',
          late
            ? '/youtube-timedtext.json?v=latepot0001&pot=late'
            : '/youtube-timedtext.json?v=latepot0001',
        ),
      readTrack: async (url) => {
        urls.push(url);
        return late && url.includes('pot=late') ? JSON.stringify(TIMEDTEXT) : '';
      },
    });
    try {
      session.start();
      await vi.waitFor(() => expect(urls).toHaveLength(2));
      now = 1_000;
      poll.run();
      await vi.waitFor(() => expect(urls).toHaveLength(4));
      now = 5_000;
      poll.run();
      await vi.waitFor(() => expect(urls).toHaveLength(6));
      late = true;
      now = 10_000;
      poll.run();
      await vi.waitFor(() => expect(urls.length).toBeGreaterThan(6));
      (video as unknown as { dispatchEvent(event: unknown): boolean }).dispatchEvent(
        new view.Event('timeupdate', { bubbles: true }),
      );
      await vi.waitFor(() => {
        expect(doc.querySelector('sakutto-captions')?.getAttribute('data-sakutto-original')).toBe(
          'The station opens at dawn.',
        );
      });
      expect(urls.filter((url) => !url.includes('pot=late'))).toHaveLength(6);
      expect(urls.some((url) => url.includes('pot=late'))).toBe(true);
    } finally {
      session.stop();
      poll.restore();
      view.close();
    }
  });

  it('switches from DOM fallback to json3 when the player token appears later', async () => {
    const { view, doc, video, poll } = await youtubeTestWindow('latexpe0001', true);
    video.currentTime = 0.4;
    let token = false;
    const urls: string[] = [];
    const session = new VideoCaptionSession(doc as unknown as Document, {
      engine,
      labels,
      preferences: captionPreferences(),
      readPlayerResponse: async () =>
        youtubePlayerResponse('latexpe0001', '/youtube-timedtext.json?v=latexpe0001&exp=xpe'),
      readTrack: async (url) => {
        urls.push(url);
        return token
          ? JSON.stringify({
              events: [
                {
                  tStartMs: 0,
                  dDurationMs: 4000,
                  segs: [{ utf8: 'The station opens at dawn.', tOffsetMs: 0 }],
                },
              ],
            })
          : '';
      },
    });
    try {
      session.start();
      await vi.waitFor(() => expect(urls).toHaveLength(2));
      token = true;
      poll.run();
      await vi.waitFor(() => {
        const loaded = (session as unknown as { loaded: { source?: string } | null }).loaded;
        expect(loaded?.source).toBe('vod-json3');
      });
      const loadedFetches = urls.length;
      poll.run();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(urls).toHaveLength(loadedFetches);
      (video as unknown as { dispatchEvent(event: unknown): boolean }).dispatchEvent(
        new view.Event('timeupdate', { bubbles: true }),
      );
      await vi.waitFor(() => {
        expect(doc.querySelector('sakutto-captions')?.getAttribute('data-sakutto-original')).toBe(
          'The station opens at dawn.',
        );
      });
    } finally {
      session.stop();
      poll.restore();
      view.close();
    }
  });

  it('tries VTT when the page world found the token but json3 had no cues', async () => {
    const { view, doc, video } = await youtubeTestWindow('latevtt001', true);
    video.currentTime = 0.4;
    const urls: string[] = [];
    const session = new VideoCaptionSession(doc as unknown as Document, {
      engine,
      labels,
      preferences: captionPreferences(),
      readPlayerResponse: async () =>
        youtubePlayerResponse('latevtt001', '/youtube-timedtext.json?v=latevtt001&exp=xpe'),
      readTrack: async (url) => {
        urls.push(url);
        if (url.includes('fmt=json3')) return { body: '', proof: true };
        if (url.includes('fmt=vtt')) {
          return {
            body: 'WEBVTT\n\n00:00:00.000 --> 00:00:04.000\nThe station opens at dawn.\n',
            proof: true,
          };
        }
        return { body: '', proof: false };
      },
    });
    try {
      session.start();
      await vi.waitFor(() => expect(urls.some((url) => url.includes('fmt=vtt'))).toBe(true));
      await vi.waitFor(() => {
        const loaded = (session as unknown as { loaded: { cues: unknown[] } | null }).loaded;
        expect(loaded?.cues.length).toBeGreaterThan(0);
      });
      (video as unknown as { dispatchEvent(event: unknown): boolean }).dispatchEvent(
        new view.Event('timeupdate', { bubbles: true }),
      );
      (
        doc.defaultView as unknown as { dispatchEvent(event: unknown): boolean } | null
      )?.dispatchEvent(new view.Event('timeupdate'));
      await vi.waitFor(() => {
        expect(doc.querySelector('sakutto-captions')?.getAttribute('data-sakutto-original')).toBe(
          'The station opens at dawn.',
        );
      });
    } finally {
      session.stop();
      view.close();
    }
  });

  it('skips VTT when the page world could not obtain a token', async () => {
    const { view, doc, video } = await youtubeTestWindow('notokenvtt1', true);
    video.currentTime = 0.4;
    const urls: string[] = [];
    const session = new VideoCaptionSession(doc as unknown as Document, {
      engine,
      labels,
      preferences: captionPreferences(),
      readPlayerResponse: async () =>
        youtubePlayerResponse('notokenvtt1', '/youtube-timedtext.json?v=notokenvtt1&exp=xpe'),
      readTrack: async (url) => {
        urls.push(url);
        return { body: '', proof: false };
      },
    });
    try {
      session.start();
      await vi.waitFor(() => expect(urls).toHaveLength(1));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(urls).toHaveLength(1);
      expect(urls[0]).toContain('fmt=json3');
    } finally {
      session.stop();
      view.close();
    }
  });

  it('keeps an exhausted timedtext URL capped while polling for player updates', async () => {
    const { view, doc, poll } = await youtubeTestWindow('emptycap001', true);
    let now = 0;
    let fetches = 0;
    let playerReads = 0;
    const session = new VideoCaptionSession(doc as unknown as Document, {
      engine,
      labels,
      preferences: captionPreferences(),
      now: () => now,
      readPlayerResponse: async () => {
        playerReads += 1;
        return youtubePlayerResponse('emptycap001', '/youtube-timedtext.json?v=emptycap001');
      },
      readTrack: async () => {
        fetches += 1;
        return '';
      },
    });
    try {
      session.start();
      await vi.waitFor(() => expect(fetches).toBe(2));
      now = 1_000;
      poll.run();
      await vi.waitFor(() => expect(fetches).toBe(4));
      now = 5_000;
      poll.run();
      await vi.waitFor(() => expect(fetches).toBe(6));
      const readsAfterExhaustion = playerReads;
      now = 10_000;
      poll.run();
      await vi.waitFor(() => expect(playerReads).toBeGreaterThan(readsAfterExhaustion));
      poll.run();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(fetches).toBe(6);
      // Nothing to translate must leave the video uncovered, in every browser.
      expect((doc.querySelector('sakutto-captions') as unknown as HTMLElement).hidden).toBe(true);
    } finally {
      session.stop();
      poll.restore();
      view.close();
    }
  });

  it('uses the document track when the early MAIN response has no captions', async () => {
    const { view, doc, video } = await youtubeTestWindow('earlymain01', true);
    video.currentTime = 0.4;
    const session = new VideoCaptionSession(doc as unknown as Document, {
      engine,
      labels,
      preferences: captionPreferences(),
      readPlayerResponse: async () => youtubePlayerResponse('earlymain01', '', false),
      readTrack: async () => JSON.stringify(TIMEDTEXT),
    });
    session.start();
    await vi.waitFor(() => {
      expect(doc.querySelector('sakutto-captions')?.getAttribute('data-sakutto-original')).toBe(
        'The station opens at dawn.',
      );
    });
    session.stop();
    view.close();
  });

  it('polls for tracks that were absent from the first player response', async () => {
    const { view, doc, video, poll } = await youtubeTestWindow('latetrack1', false);
    let ready = false;
    const session = new VideoCaptionSession(doc as unknown as Document, {
      engine,
      labels,
      preferences: captionPreferences(),
      readPlayerResponse: async () =>
        youtubePlayerResponse('latetrack1', '/youtube-timedtext.json?v=latetrack1', ready),
      readTrack: async () => JSON.stringify(TIMEDTEXT),
    });
    try {
      session.start();
      await new Promise((resolve) => setTimeout(resolve, 20));
      ready = true;
      poll.run();
      await new Promise((resolve) => setTimeout(resolve, 20));
      (video as unknown as { dispatchEvent(event: unknown): boolean }).dispatchEvent(
        new view.Event('timeupdate', { bubbles: true }),
      );
      await vi.waitFor(() => {
        expect(doc.querySelector('sakutto-captions')?.getAttribute('data-sakutto-original')).toBe(
          'The station opens at dawn.',
        );
      });
    } finally {
      session.stop();
      poll.restore();
      view.close();
    }
  });

  it('removes addtrack from the same TextTrackList it subscribed to', async () => {
    const { Window } = await import('happy-dom');
    const view = new Window({ url: 'https://www.youtube.com/watch?v=aaaaaaaaaaa' });
    const doc = view.document;
    doc.body.innerHTML = youtubeWatchMarkup('aaaaaaaaaaa', true);
    const video = doc.querySelector('video') as unknown as HTMLVideoElement;
    stubMedia(video, { paused: false, width: 640, height: 360, currentTime: 0.4 });
    const list = video.textTracks;
    Object.defineProperty(video, 'textTracks', { configurable: true, get: () => list });
    const added: EventListener[] = [];
    const removed: EventListener[] = [];
    const originalAdd = list.addEventListener.bind(list);
    const originalRemove = list.removeEventListener.bind(list);
    Object.defineProperty(list, 'addEventListener', {
      configurable: true,
      value: (type: string, listener: EventListenerOrEventListenerObject) => {
        if (type === 'addtrack' && typeof listener === 'function') added.push(listener);
        return originalAdd(type, listener);
      },
    });
    Object.defineProperty(list, 'removeEventListener', {
      configurable: true,
      value: (type: string, listener: EventListenerOrEventListenerObject) => {
        if (type === 'addtrack' && typeof listener === 'function') removed.push(listener);
        return originalRemove(type, listener);
      },
    });

    const session = new VideoCaptionSession(doc as unknown as Document, {
      engine,
      labels,
      preferences: {
        enabled: true,
        targetLanguage: 'ja',
        form: 'polite',
        display: 'bilingual',
        tier: 'g',
      },
      readTrack: async () => JSON.stringify(TIMEDTEXT),
    });
    session.start();
    expect(added.length).toBeGreaterThan(0);
    session.stop();
    expect(removed).toEqual(added);
    view.close();
  });
});

async function youtubeTestWindow(videoId: string, captions: boolean) {
  const { Window } = await import('happy-dom');
  const view = new Window({ url: `https://www.youtube.com/watch?v=${videoId}` });
  const doc = view.document;
  doc.body.innerHTML = youtubeWatchMarkup(videoId, captions);
  const video = doc.querySelector('video') as unknown as HTMLVideoElement;
  stubMedia(video, { paused: false, width: 640, height: 360, currentTime: 0.4 });
  const poll = captureEmptyTrackPoll(view);
  return { view, doc, video, poll };
}

function captionPreferences() {
  return {
    enabled: true,
    targetLanguage: 'ja',
    form: 'polite' as const,
    display: 'bilingual' as const,
    tier: 'g' as const,
  };
}

function youtubePlayerResponse(videoId: string, baseUrl: string, captions = true) {
  return {
    videoDetails: { videoId, defaultAudioLanguage: 'en' },
    captions: {
      playerCaptionsTracklistRenderer: {
        captionTracks: captions
          ? [{ baseUrl, languageCode: 'en', name: { simpleText: 'English' } }]
          : [],
      },
    },
  };
}

function captureEmptyTrackPoll(view: {
  setInterval: (
    callback: (...args: unknown[]) => unknown,
    delay?: number,
    ...args: unknown[]
  ) => unknown;
}): {
  run: () => void;
  restore: () => void;
} {
  const original = view.setInterval.bind(view);
  let poll: (() => void) | undefined;
  const spy = vi.spyOn(view, 'setInterval').mockImplementation(((
    handler: TimerHandler,
    timeout?: number,
    ...args: unknown[]
  ) => {
    if (timeout === X_EMPTY_TRACK_POLL_MS && typeof handler === 'function') {
      poll = handler as () => void;
      return 1;
    }
    return original(handler as (...args: unknown[]) => unknown, timeout, ...args);
  }) as typeof view.setInterval);
  return {
    run: () => {
      if (!poll) throw new Error('missing empty YouTube poll');
      poll();
    },
    restore: () => spy.mockRestore(),
  };
}

function youtubeWatchMarkup(videoId: string, captions: boolean): string {
  const tracks = captions
    ? `"captions": { "playerCaptionsTracklistRenderer": { "captionTracks": [{
        "baseUrl": "/youtube-timedtext.json?v=${videoId}",
        "languageCode": "en",
        "name": { "simpleText": "English" }
      }] } }`
    : '"captions": { "playerCaptionsTracklistRenderer": { "captionTracks": [] } }';
  return `
      <div id="movie_player">
        <video id="player" class="html5-main-video"></video>
      </div>
      <script>
        var ytInitialPlayerResponse = {
          "videoDetails": { "videoId": "${videoId}" },
          ${tracks}
        };
      </script>
    `;
}

function delayedEngine(gate: Promise<void>): PageEngine {
  return {
    async *translate(segments, options) {
      await gate;
      for (const segment of segments) {
        yield {
          id: segment.id,
          final: fakeTranslateText(segment.text, options.tgt),
          engine: 'plamo',
        };
      }
    },
  };
}

function stubMedia(
  video: HTMLVideoElement,
  options: {
    paused: boolean;
    width: number;
    height: number;
    currentTime?: number;
    duration?: number;
  },
): void {
  Object.defineProperty(video, 'paused', { configurable: true, get: () => options.paused });
  Object.defineProperty(video, 'ended', { configurable: true, get: () => false });
  Object.defineProperty(video, 'readyState', { configurable: true, get: () => 4 });
  Object.defineProperty(video, 'muted', { configurable: true, get: () => true });
  Object.defineProperty(video, 'volume', { configurable: true, get: () => 1 });
  Object.defineProperty(video, 'currentTime', {
    configurable: true,
    get: () => options.currentTime ?? 0,
    set: (value: number) => {
      options.currentTime = value;
    },
  });
  Object.defineProperty(video, 'duration', {
    configurable: true,
    get: () => options.duration ?? 10,
  });
  video.getBoundingClientRect = () =>
    ({
      x: 0,
      y: 0,
      left: 0,
      top: 0,
      right: options.width,
      bottom: options.height,
      width: options.width,
      height: options.height,
      toJSON() {
        return {};
      },
    }) as DOMRect;
}
