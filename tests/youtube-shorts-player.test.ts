// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from 'vitest';
import { pickPrimaryVideo } from '@/captions/html5';
import { captionsAllowedOnPage } from '@/captions/sites';
import { pageReadPlayerResponse } from '@/captions/youtube';

describe('YouTube Shorts player support', () => {
  const originalPath = window.location.pathname;

  afterEach(() => {
    window.history.replaceState(null, '', originalPath || '/');
    document.body.innerHTML = '';
  });

  it('prefers #shorts-player on /shorts/ routes even when a hidden #movie_player exists', () => {
    window.history.replaceState(null, '', '/shorts/abc123');
    document.body.innerHTML = `
      <div id="movie_player"><video id="old" class="html5-main-video"></video></div>
      <div id="shorts-player"><video id="short" class="html5-main-video"></video></div>
    `;
    const oldPlayer = document.getElementById('movie_player') as HTMLElement & {
      getPlayerResponse?: () => unknown;
    };
    const shortsPlayer = document.getElementById('shorts-player') as HTMLElement & {
      getPlayerResponse?: () => unknown;
    };
    oldPlayer.getPlayerResponse = () => ({ videoDetails: { videoId: 'old' } });
    shortsPlayer.getPlayerResponse = () => ({ videoDetails: { videoId: 'short' } });

    expect(pickPrimaryVideo(document)?.id).toBe('short');
    expect(pageReadPlayerResponse()).toEqual({ videoDetails: { videoId: 'short' } });
    expect(captionsAllowedOnPage('example.com', [], document)).toBe(true);
  });

  it('falls back to #shorts-player when #movie_player is absent', () => {
    window.history.replaceState(null, '', '/watch?v=xyz');
    document.body.innerHTML = `
      <div id="shorts-player"><video id="only-short"></video></div>
    `;
    const shortsPlayer = document.getElementById('shorts-player') as HTMLElement & {
      getPlayerResponse?: () => unknown;
    };
    shortsPlayer.getPlayerResponse = () => ({ videoDetails: { videoId: 'only-short' } });

    expect(pickPrimaryVideo(document)?.id).toBe('only-short');
    expect(pageReadPlayerResponse()).toEqual({ videoDetails: { videoId: 'only-short' } });
    expect(captionsAllowedOnPage('example.com', [], document)).toBe(true);
  });
});
