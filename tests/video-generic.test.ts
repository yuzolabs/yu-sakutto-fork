// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from 'vitest';
import { maskGenericCaptionDom, readGenericCaptionDom } from '@/captions/generic';

describe('generic caption DOM', () => {
  afterEach(() => {
    document.documentElement.innerHTML = '<head></head><body></body>';
  });

  it('returns one caption-like node and never joins a neighbour', () => {
    document.body.innerHTML = `
      <video></video>
      <div class="captions">The north window sells tickets.</div>
      <div class="subtitles">a red train waits at platform two.</div>
    `;
    expect(readGenericCaptionDom(document)).toBe('The north window sells tickets.');
  });

  it('prefers the first neighbour caption when it is a short spoken token like Off', () => {
    document.body.innerHTML = `
      <video></video>
      <div class="captions">Off</div>
      <div class="subtitles">a red train waits at platform two.</div>
    `;
    expect(readGenericCaptionDom(document)).toBe('Off');
  });

  it('drops target-language text so Japanese cannot leak into the source', () => {
    document.body.innerHTML = `
      <div class="caption">北側窓口では予約不要の切符を売っています。</div>
      <div class="captions">The north window sells tickets.</div>
    `;
    expect(readGenericCaptionDom(document, { targetLanguage: 'ja' })).toBe(
      'The north window sells tickets.',
    );
    expect(readGenericCaptionDom(document, { targetLanguage: 'ja' })).not.toMatch(/北側|切符|予約/);
  });

  it('reads and masks a caption container that also holds a settings button', () => {
    document.body.innerHTML = `
      <div id="player">
        <video></video>
        <div class="captions">
          <span>The station opens at dawn.</span>
          <button aria-label="Settings" aria-haspopup="menu">…</button>
        </div>
      </div>
    `;
    expect(readGenericCaptionDom(document)).toBe('The station opens at dawn.');
    const video = document.querySelector('video') as HTMLVideoElement;
    maskGenericCaptionDom(document, video);
    const container = document.querySelector('.captions') as HTMLElement;
    const captionText = container.querySelector('span') as HTMLElement;
    const settings = container.querySelector('button') as HTMLElement;
    expect(captionText.hasAttribute('data-sakutto-native-caption')).toBe(true);
    expect(settings.hasAttribute('data-sakutto-native-caption')).toBe(false);
    // The container itself stays unmasked so the settings control is not hidden with it.
    expect(container.hasAttribute('data-sakutto-native-caption')).toBe(false);
  });

  it('reads a short spoken caption when a settings button shares its container', () => {
    document.body.innerHTML = `
      <div id="player">
        <video></video>
        <div class="captions">Off<button aria-label="Settings" aria-haspopup="menu">…</button></div>
      </div>
    `;
    expect(readGenericCaptionDom(document)).toBe('Off');
  });

  it('keeps a short spoken caption when the settings heading is only inside nav chrome', () => {
    document.body.innerHTML = `
      <div id="player">
        <video></video>
        <div class="captions">
          <span class="caption-line">Off</span>
          <nav>
            <h3 class="subtitles-heading">Subtitles</h3>
            <button aria-label="Settings" aria-haspopup="menu">Settings</button>
          </nav>
        </div>
      </div>
    `;
    expect(readGenericCaptionDom(document)).toBe('Off');
    const video = document.querySelector('video') as HTMLVideoElement;
    maskGenericCaptionDom(document, video);
    expect(
      document.querySelector('.caption-line')?.hasAttribute('data-sakutto-native-caption'),
    ).toBe(true);
    expect(
      document.querySelector('.subtitles-heading')?.hasAttribute('data-sakutto-native-caption'),
    ).toBe(false);
  });

  it('leaves subtitle settings chrome inside the player unmasked', () => {
    document.body.innerHTML = `
      <div id="player">
        <video></video>
        <div class="captions">The station opens at dawn.</div>
        <div class="subtitle-settings-wrapper">
          <button class="subtitle-trigger" aria-haspopup="listbox">Subtitles</button>
          <ul class="subtitle-settings-menu" role="menu">
            <li class="subtitle-option" role="menuitem">Subtitles</li>
          </ul>
          <div class="caption-popup" role="listbox">
            <span class="subtitle-language">Japanese</span>
          </div>
        </div>
      </div>
    `;
    const video = document.querySelector('video') as HTMLVideoElement;
    maskGenericCaptionDom(document, video);
    expect(document.querySelector('.captions')?.hasAttribute('data-sakutto-native-caption')).toBe(
      true,
    );
    const menuNodes = document.querySelectorAll(
      '.subtitle-settings-wrapper, .subtitle-trigger, [role~="menu"], [role~="menuitem"], [role~="listbox"], .subtitle-language',
    );
    expect(menuNodes).toHaveLength(6);
    for (const node of menuNodes) {
      expect(node.hasAttribute('data-sakutto-native-caption')).toBe(false);
    }
    expect(document.querySelectorAll('[data-sakutto-native-caption]')).toHaveLength(1);
  });

  it('masks a caption under aria-haspopup="false"', () => {
    document.body.innerHTML = `
      <div id="player">
        <video></video>
        <div aria-haspopup="false">
          <div class="captions">The station opens at dawn.</div>
        </div>
      </div>
    `;
    const video = document.querySelector('video') as HTMLVideoElement;
    maskGenericCaptionDom(document, video);
    expect(document.querySelector('.captions')?.hasAttribute('data-sakutto-native-caption')).toBe(
      true,
    );
    expect(document.querySelectorAll('[data-sakutto-native-caption]')).toHaveLength(1);
  });

  it('reads the real caption when menu-like chrome comes first', () => {
    document.body.innerHTML = `
      <div class="subtitle-settings-wrapper">
        <ul class="subtitle-settings-menu" role="menu">
          <li class="subtitle-option" role="menuitem">Subtitles</li>
        </ul>
      </div>
      <div class="captions">The north window sells tickets.</div>
    `;
    expect(readGenericCaptionDom(document)).toBe('The north window sells tickets.');
  });

  it('prefers the spoken line over a lazy settings heading without a menu panel', () => {
    document.body.innerHTML = `
      <div id="player">
        <video></video>
        <div class="subtitle-settings-wrapper">
          <h3 class="subtitles-heading">Subtitles</h3>
          <button class="subtitle-trigger" aria-haspopup="menu">Settings</button>
        </div>
        <div class="captions">The station opens at dawn.</div>
      </div>
    `;
    expect(readGenericCaptionDom(document)).toBe('The station opens at dawn.');
    const video = document.querySelector('video') as HTMLVideoElement;
    maskGenericCaptionDom(document, video);
    expect(document.querySelector('.captions')?.hasAttribute('data-sakutto-native-caption')).toBe(
      true,
    );
    expect(
      document
        .querySelector('.subtitle-settings-wrapper')
        ?.hasAttribute('data-sakutto-native-caption'),
    ).toBe(false);
    expect(
      document.querySelector('.subtitles-heading')?.hasAttribute('data-sakutto-native-caption'),
    ).toBe(false);
  });

  it('drops a settings heading that is only a sibling of its trigger', () => {
    document.body.innerHTML = `
      <div id="player">
        <video></video>
        <h3 class="subtitles-heading">Subtitles</h3>
        <button aria-haspopup="menu">Settings</button>
        <div class="captions">The station opens at dawn.</div>
      </div>
    `;
    expect(readGenericCaptionDom(document)).toBe('The station opens at dawn.');
  });

  it('drops a settings heading when the trigger sits in another branch of the player', () => {
    document.body.innerHTML = `
      <div id="player">
        <video></video>
        <div><h3 class="subtitles-heading">Subtitles</h3></div>
        <div><button aria-haspopup="menu">Settings</button></div>
        <div class="captions">The station opens at dawn.</div>
      </div>
    `;
    expect(readGenericCaptionDom(document)).toBe('The station opens at dawn.');
  });

  it('prefers speech over an inline language label on a settings control', () => {
    document.body.innerHTML = `
      <div id="player">
        <video></video>
        <div class="subtitle-control">English<button aria-haspopup="menu">…</button></div>
        <div class="captions">The station opens at dawn.</div>
      </div>
    `;
    expect(readGenericCaptionDom(document)).toBe('The station opens at dawn.');
  });

  it('ignores a link-styled settings control when reading captions', () => {
    document.body.innerHTML = `
      <div id="player">
        <video></video>
        <div class="subtitle-controls"><a href="#" role="button" aria-label="Subtitle settings">Accessibility options</a></div>
        <div class="captions">The station opens at dawn.</div>
      </div>
    `;
    expect(readGenericCaptionDom(document)).toBe('The station opens at dawn.');
  });

  it('reads Off from a caption-label child beside a settings trigger', () => {
    document.body.innerHTML = `
      <div id="player">
        <video></video>
        <div class="captions"><span class="caption-label">Off</span></div>
        <button aria-haspopup="menu">Settings</button>
      </div>
    `;
    expect(readGenericCaptionDom(document)).toBe('Off');
  });

  it('drops a heading-only subtitle wrapper beside its settings trigger when speech is empty', () => {
    document.body.innerHTML = `
      <div id="player">
        <video></video>
        <div class="subtitle-options"><h3 class="subtitles-heading">Subtitles</h3></div>
        <button aria-haspopup="menu">Settings</button>
        <div class="captions"></div>
      </div>
    `;
    expect(readGenericCaptionDom(document)).toBe('');
  });

  it('keeps a short spoken caption next to a lazy settings heading', () => {
    document.body.innerHTML = `
      <div id="player">
        <video></video>
        <div class="subtitle-settings-wrapper">
          <h3 class="subtitles-heading">Subtitles</h3>
          <button aria-haspopup="menu">Settings</button>
        </div>
        <div class="captions">Off<button aria-label="Settings" aria-haspopup="menu">…</button></div>
      </div>
    `;
    expect(readGenericCaptionDom(document)).toBe('Off');
  });

  it('keeps a short spoken caption beside a separate settings trigger', () => {
    document.body.innerHTML = `
      <div id="player">
        <video></video>
        <div class="captions">Off</div>
        <button aria-haspopup="menu">Settings</button>
      </div>
    `;
    expect(readGenericCaptionDom(document)).toBe('Off');
  });

  it('keeps a short spoken caption ahead of a later competing caption line', () => {
    document.body.innerHTML = `
      <div id="player">
        <video></video>
        <div class="captions">Off<button aria-label="Settings" aria-haspopup="menu">…</button></div>
        <div class="subtitles">The station opens at dawn.</div>
      </div>
    `;
    expect(readGenericCaptionDom(document)).toBe('Off');
  });

  it('reads Off when settings nav lives inside the same captions container', () => {
    document.body.innerHTML = `
      <div id="player">
        <video></video>
        <div class="captions">
          <span class="caption-line">Off</span>
          <nav><h3>Subtitles</h3><button aria-haspopup="menu">Settings</button></nav>
        </div>
      </div>
    `;
    expect(readGenericCaptionDom(document)).toBe('Off');
  });

  it('prefers the spoken line over a settings wrapper heading and menu', () => {
    document.body.innerHTML = `
      <div id="player">
        <video></video>
        <div class="subtitle-settings-wrapper">
          <h3 class="subtitles-heading">Subtitles</h3>
          <button class="subtitle-trigger" aria-haspopup="menu">Settings</button>
          <ul class="subtitle-settings-menu" role="menu">
            <li role="menuitem">Subtitles</li>
          </ul>
        </div>
        <div class="captions">The station opens at dawn.</div>
      </div>
    `;
    expect(readGenericCaptionDom(document)).toBe('The station opens at dawn.');
    const video = document.querySelector('video') as HTMLVideoElement;
    maskGenericCaptionDom(document, video);
    expect(document.querySelector('.captions')?.hasAttribute('data-sakutto-native-caption')).toBe(
      true,
    );
    expect(
      document
        .querySelector('.subtitle-settings-wrapper')
        ?.hasAttribute('data-sakutto-native-caption'),
    ).toBe(false);
    expect(
      document.querySelector('.subtitles-heading')?.hasAttribute('data-sakutto-native-caption'),
    ).toBe(false);
  });

  it('prefers the spoken line over a settings wrapper heading outside a menu role', () => {
    document.body.innerHTML = `
      <div id="player">
        <video></video>
        <div class="subtitle-settings-wrapper">
          <h3 class="subtitles-heading">Subtitles</h3>
          <button class="subtitle-trigger" aria-haspopup="false">Settings</button>
        </div>
        <div class="captions">The station opens at dawn.</div>
      </div>
    `;
    expect(readGenericCaptionDom(document)).toBe('The station opens at dawn.');
    const video = document.querySelector('video') as HTMLVideoElement;
    maskGenericCaptionDom(document, video);
    expect(document.querySelector('.captions')?.hasAttribute('data-sakutto-native-caption')).toBe(
      true,
    );
    expect(
      document
        .querySelector('.subtitle-settings-wrapper')
        ?.hasAttribute('data-sakutto-native-caption'),
    ).toBe(false);
    expect(
      document.querySelector('.subtitles-heading')?.hasAttribute('data-sakutto-native-caption'),
    ).toBe(false);
  });

  it('hides a direct text caption without masking the settings button', () => {
    document.body.innerHTML = `
      <div id="player">
        <video></video>
        <div class="captions">The station opens at dawn.<button aria-haspopup="menu">Settings</button></div>
      </div>
    `;
    expect(readGenericCaptionDom(document)).toBe('The station opens at dawn.');
    const video = document.querySelector('video') as HTMLVideoElement;
    maskGenericCaptionDom(document, video);
    const container = document.querySelector('.captions') as HTMLElement;
    const settings = container.querySelector('button') as HTMLElement;
    expect(container.hasAttribute('data-sakutto-native-caption')).toBe(true);
    expect(settings.hasAttribute('data-sakutto-native-caption')).toBe(false);
  });

  it('hides direct text and child elements around a settings button', () => {
    document.body.innerHTML = `
      <div id="player">
        <video></video>
        <div class="captions">The station opens at <em>dawn.</em><button aria-haspopup="menu">Settings</button></div>
      </div>
    `;
    expect(readGenericCaptionDom(document)).toBe('The station opens at dawn.');
    const video = document.querySelector('video') as HTMLVideoElement;
    maskGenericCaptionDom(document, video);
    const container = document.querySelector('.captions') as HTMLElement;
    const emphasis = container.querySelector('em') as HTMLElement;
    const settings = container.querySelector('button') as HTMLElement;
    expect(container.hasAttribute('data-sakutto-native-caption')).toBe(true);
    expect(emphasis.hasAttribute('data-sakutto-native-caption')).toBe(true);
    expect(settings.hasAttribute('data-sakutto-native-caption')).toBe(false);
  });

  it('keeps inline link text when reading and masking a caption', () => {
    document.body.innerHTML = `
      <div id="player">
        <video></video>
        <div class="captions">The station opens at <a href="#">dawn.</a><button aria-haspopup="menu">Settings</button></div>
      </div>
    `;
    expect(readGenericCaptionDom(document)).toBe('The station opens at dawn.');
    const video = document.querySelector('video') as HTMLVideoElement;
    maskGenericCaptionDom(document, video);
    const container = document.querySelector('.captions') as HTMLElement;
    const link = container.querySelector('a') as HTMLElement;
    const settings = container.querySelector('button') as HTMLElement;
    expect(container.hasAttribute('data-sakutto-native-caption')).toBe(true);
    expect(link.hasAttribute('data-sakutto-native-caption')).toBe(true);
    expect(settings.hasAttribute('data-sakutto-native-caption')).toBe(false);
  });

  it('ignores the overlay host and player controls', () => {
    document.body.innerHTML = `
      <sakutto-captions class="caption">駅は夜明けに開きます。</sakutto-captions>
      <button class="subtitle">CC</button>
      <div class="captions">The station opens at dawn.</div>
    `;
    expect(readGenericCaptionDom(document, { targetLanguage: 'ja' })).toBe(
      'The station opens at dawn.',
    );
  });
});
