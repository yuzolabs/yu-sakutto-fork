// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { dragRect, selectRegion } from '@/dom/region-select';
import { appendOnTop, uiShadow } from '@/dom/overlay';
import { startRegionSelection } from '@/shared/page-bridge';

const page = vi.hoisted(() => ({
  ready: true,
  sendMessage: vi.fn<(tabId: number, message: { type: string }) => Promise<unknown>>(),
}));

vi.mock('wxt/browser', () => ({
  browser: {
    runtime: { id: 'test-extension' },
    i18n: { getMessage: () => '' },
    scripting: {
      executeScript: vi.fn(async () => {
        throw new Error('cannot access');
      }),
    },
    tabs: {
      sendMessage: (tabId: number, message: { type: string }) =>
        message.type === 'page:info'
          ? Promise.resolve(page.ready ? { lang: 'en' } : undefined)
          : page.sendMessage(tabId, message),
    },
  },
}));

function open() {
  const selection = selectRegion(document, 'Drag over the text');
  const host = document.querySelector<HTMLElement>('[data-sakutto-region-select]');
  const layer = uiShadow(host)?.querySelector<HTMLElement>('.layer');
  if (!host || !layer) throw new Error('selector was not mounted');
  const pointer = (type: string, x: number, y: number, button = 0) =>
    layer.dispatchEvent(
      new PointerEvent(type, { clientX: x, clientY: y, button, pointerId: 1, bubbles: true }),
    );
  return { selection, host, layer, pointer };
}

afterEach(() => {
  page.ready = true;
  page.sendMessage.mockReset();
  document.documentElement
    .querySelectorAll('[data-sakutto-region-select]')
    .forEach((node) => node.remove());
});

describe('screen region selector', () => {
  it('returns the dragged rectangle and removes itself before resolving', async () => {
    const { selection, host, layer, pointer } = open();
    expect(layer.querySelector('.hint')?.textContent).toBe('Drag over the text');
    pointer('pointerdown', 120, 90);
    pointer('pointermove', 40, 30);
    const box = layer.querySelector<HTMLElement>('.box');
    expect(box?.hidden).toBe(false);
    expect(box?.style.width).toBe('80px');
    pointer('pointerup', 20, 10);
    await expect(selection.result).resolves.toEqual({ x: 20, y: 10, width: 100, height: 80 });
    expect(host.isConnected).toBe(false);
  });

  it('keeps waiting after a drag below the minimum size', async () => {
    const { selection, host, pointer } = open();
    pointer('pointerdown', 50, 50);
    pointer('pointerup', 53, 90);
    expect(host.isConnected).toBe(true);
    pointer('pointerdown', 50, 50);
    pointer('pointerup', 90, 90);
    await expect(selection.result).resolves.toEqual({ x: 50, y: 50, width: 40, height: 40 });
  });

  it('cancels on Escape without letting the page see the key', async () => {
    const { selection, host } = open();
    const pageKey = vi.fn();
    document.addEventListener('keydown', pageKey);
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    document.removeEventListener('keydown', pageKey);
    await expect(selection.result).resolves.toBeNull();
    expect(host.isConnected).toBe(false);
    expect(pageKey).not.toHaveBeenCalled();
  });

  it('cancels on right-click and suppresses the browser menu', async () => {
    const { selection, layer, pointer } = open();
    pointer('pointerdown', 5, 5, 2);
    const menu = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    layer.dispatchEvent(menu);
    expect(menu.defaultPrevented).toBe(true);
    await expect(selection.result).resolves.toBeNull();
  });

  it.each(['blur', 'resize'])('cancels an active drag on window %s', async (type) => {
    const add = vi.spyOn(window, 'addEventListener');
    const remove = vi.spyOn(window, 'removeEventListener');
    const { selection, host, pointer } = open();
    try {
      pointer('pointerdown', 20, 20);
      pointer('pointermove', 60, 60);
      window.dispatchEvent(new Event(type));
      pointer('pointerup', 70, 70);

      await expect(selection.result).resolves.toBeNull();
      expect(host.isConnected).toBe(false);
      for (const event of ['blur', 'resize']) {
        const listener = add.mock.calls.find(([name]) => name === event)?.[1];
        expect(listener).toBeTypeOf('function');
        expect(remove).toHaveBeenCalledWith(event, listener);
      }
    } finally {
      selection.cancel();
      add.mockRestore();
      remove.mockRestore();
    }
  });

  it('clamps a drag that leaves the viewport', () => {
    expect(dragRect({ x: 90, y: 70 }, { x: -20, y: 500 }, { width: 100, height: 200 })).toEqual({
      x: 0,
      y: 70,
      width: 90,
      height: 130,
    });
  });
});

describe('starting the selector in a tab', () => {
  it('asks the top frame and reports that it opened', async () => {
    page.sendMessage.mockResolvedValue(true);
    await expect(startRegionSelection(4)).resolves.toBe(true);
    expect(page.sendMessage).toHaveBeenCalledWith(4, { type: 'image:region-start' });
  });

  it('reports a page that cannot be injected', async () => {
    page.ready = false;
    await expect(startRegionSelection(4)).resolves.toBe(false);
    expect(page.sendMessage).not.toHaveBeenCalled();
  });
});

describe('appendOnTop', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    Reflect.deleteProperty(HTMLElement.prototype, 'showPopover');
  });

  it('opens the host in the top layer, inside the topmost modal dialog', () => {
    const showPopover = vi.fn();
    Object.assign(HTMLElement.prototype, { showPopover });
    const dialog = document.createElement('dialog');
    document.body.append(dialog);
    const query = vi
      .spyOn(document, 'querySelectorAll')
      .mockReturnValue([dialog] as unknown as NodeListOf<Element>);
    const host = document.createElement('div');

    appendOnTop(document, host);

    expect(query).toHaveBeenCalledWith('dialog:modal');
    expect(host.parentElement).toBe(dialog);
    expect(host.popover).toBe('manual');
    expect(showPopover).toHaveBeenCalledOnce();
    dialog.remove();
  });

  it('goes inside a fullscreen container, but not inside fullscreen media', () => {
    const viewer = document.createElement('div');
    const video = document.createElement('video');
    document.body.append(viewer, video);
    let full: Element = viewer;
    Object.defineProperty(document, 'fullscreenElement', {
      configurable: true,
      get: () => full,
    });
    const host = document.createElement('div');

    appendOnTop(document, host);
    expect(host.parentElement).toBe(viewer);
    full = video;
    appendOnTop(document, host);
    expect(host.parentElement).toBe(document.documentElement);

    Reflect.deleteProperty(document, 'fullscreenElement');
    host.remove();
    viewer.remove();
    video.remove();
  });

  it('prefers the modal containing focus over a later modal in DOM order', () => {
    const focused = document.createElement('dialog');
    const later = document.createElement('dialog');
    const button = document.createElement('button');
    focused.append(button);
    document.body.append(focused, later);
    focused.showModal();
    later.showModal();
    button.focus();
    vi.spyOn(button, 'closest').mockImplementation((selector) =>
      selector === 'dialog:modal' ? focused : null,
    );
    vi.spyOn(document, 'querySelectorAll').mockReturnValue([
      focused,
      later,
    ] as unknown as NodeListOf<Element>);
    const host = document.createElement('div');

    try {
      expect(document.activeElement).toBe(button);
      appendOnTop(document, host);
      expect(host.parentElement).toBe(focused);
    } finally {
      focused.remove();
      later.remove();
    }
  });

  it('uses the document element when there is no modal dialog', () => {
    const host = document.createElement('div');
    appendOnTop(document, host);
    expect(host.parentElement).toBe(document.documentElement);
    host.remove();
  });
});
