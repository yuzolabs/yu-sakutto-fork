// @vitest-environment happy-dom
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  firefox: false,
  allSites: false,
  requestResult: false,
  requests: [] as string[][],
}));

vi.mock('wxt/browser', () => ({
  browser: {
    i18n: { getMessage: (key: string) => key, getUILanguage: () => 'en-US' },
    permissions: {
      request: async ({ origins }: { origins: string[] }) => {
        state.requests.push(origins);
        return state.requestResult;
      },
    },
  },
}));

vi.mock('@/shared/browser', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/shared/browser')>();
  return { ...actual, isFirefoxBuild: () => state.firefox };
});

vi.mock('@/dom/all-sites', () => ({
  allSitesGrantCoversOrigins: () => state.allSites,
}));

const { default: XBodySetting } = await import('@/ui/XBodySetting.svelte');

let target: HTMLDivElement;
let instance: Record<string, unknown> | undefined;

async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
  flushSync();
}

function unmountSetting(): void {
  if (!instance) return;
  unmount(instance);
  instance = undefined;
}

function mountSetting(props: {
  checked: boolean;
  onChange: (translateXBody: boolean) => boolean | void | Promise<boolean | void>;
  onPermissionDenied?: () => void;
}) {
  instance = mount(XBodySetting, { target, props });
  flushSync();
}

function checkbox(): HTMLInputElement {
  const input = target.querySelector<HTMLInputElement>('[data-sakutto="x-body"]');
  if (!input) throw new Error('missing x-body checkbox');
  return input;
}

beforeEach(() => {
  state.firefox = false;
  state.allSites = false;
  state.requestResult = false;
  state.requests = [];
  target = document.createElement('div');
  document.body.append(target);
});

afterEach(() => {
  unmountSetting();
  target.remove();
});

describe('XBodySetting', () => {
  it('renders checkbox, label, and help in Chrome builds and nothing in Firefox builds', () => {
    mountSetting({ checked: false, onChange: () => undefined });
    expect(target.querySelector('[data-sakutto="x-body"]')).not.toBeNull();
    expect(target.textContent).toContain('xBodySetting');
    expect(target.textContent).toContain('xBodySettingHelp');

    unmountSetting();
    state.firefox = true;
    mountSetting({ checked: false, onChange: () => undefined });
    expect(target.querySelector('[data-sakutto="x-body"]')).toBeNull();
    expect(target.textContent?.trim()).toBe('');
  });

  it('requests https://x.com/* and calls onChange(true) when granted', async () => {
    state.requestResult = true;
    const onChange = vi.fn(() => true);
    mountSetting({ checked: false, onChange });

    const input = checkbox();
    input.checked = true;
    input.dispatchEvent(new Event('change', { bubbles: true }));
    await settle();

    expect(state.requests).toEqual([['https://x.com/*']]);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith(true);
    expect(input.checked).toBe(true);
    expect(target.querySelector('[data-sakutto="x-body-denied"]')).toBeNull();
  });

  it('reverts, alerts, and notifies onPermissionDenied when permission is denied', async () => {
    state.requestResult = false;
    const onChange = vi.fn();
    const onPermissionDenied = vi.fn();
    mountSetting({ checked: false, onChange, onPermissionDenied });

    const input = checkbox();
    input.checked = true;
    input.dispatchEvent(new Event('change', { bubbles: true }));
    await settle();

    expect(state.requests).toEqual([['https://x.com/*']]);
    expect(input.checked).toBe(false);
    expect(onChange).not.toHaveBeenCalled();
    expect(onPermissionDenied).toHaveBeenCalledTimes(1);
    const alert = target.querySelector('[data-sakutto="x-body-denied"]');
    expect(alert).not.toBeNull();
    expect(alert?.getAttribute('role')).toBe('alert');
    expect(alert?.textContent?.trim()).toBe('xBodyPermissionDenied');
  });

  it('reverts input.checked when onChange returns false or rejects', async () => {
    state.requestResult = true;
    mountSetting({ checked: false, onChange: async () => false });

    const input = checkbox();
    input.checked = true;
    input.dispatchEvent(new Event('change', { bubbles: true }));
    await settle();
    expect(input.checked).toBe(false);

    unmountSetting();
    mountSetting({
      checked: false,
      onChange: async () => {
        throw new Error('save failed');
      },
    });

    const input2 = checkbox();
    input2.checked = true;
    input2.dispatchEvent(new Event('change', { bubbles: true }));
    await settle();
    expect(input2.checked).toBe(false);
  });

  it('calls onChange(false) without requesting permissions when unchecked', async () => {
    const onChange = vi.fn();
    mountSetting({ checked: true, onChange });

    const input = checkbox();
    input.checked = false;
    input.dispatchEvent(new Event('change', { bubbles: true }));
    await settle();

    expect(state.requests).toEqual([]);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith(false);
  });
});
