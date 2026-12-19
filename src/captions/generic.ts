import { CAPTION_OVERLAY_HOST, captionOverlayRoot } from './overlay';
import { captionTextIsTargetLanguage, stripTargetLanguageFromCaption } from './youtube';

const CAPTION_NODE_SELECTOR = [
  '[class*="caption" i]',
  '[class*="subtitle" i]',
  '[class*="subtitles" i]',
  '[data-testid*="caption" i]',
  '[data-testid*="subtitle" i]',
].join(',');

const CAPTION_MENU_PANEL_SELECTOR = [
  '[role~="menu"]',
  '[role~="menubar"]',
  '[role~="listbox"]',
].join(',');

const CAPTION_MENU_SELECTOR = [
  CAPTION_MENU_PANEL_SELECTOR,
  '[role~="menuitem"]',
  '[role~="menuitemcheckbox"]',
  '[role~="menuitemradio"]',
  '[aria-haspopup]:not([aria-haspopup="false" i])',
].join(',');

/** Controls whose subtrees are skipped when picking a caption candidate. */
export const CAPTION_CHROME_SELECTOR = [
  'button',
  'a',
  'input',
  'textarea',
  'select',
  'nav',
  CAPTION_MENU_SELECTOR,
].join(',');

/**
 * Chrome excluded from the caption text itself. Inline links are part of the spoken line,
 * so only controls and menu/nav structures are dropped here.
 */
const CAPTION_TEXT_CHROME_SELECTOR = [
  'button',
  'a[role~="button" i]',
  'a[aria-haspopup]:not([aria-haspopup="false" i])',
  'input',
  'textarea',
  'select',
  'nav',
  CAPTION_MENU_SELECTOR,
].join(',');

/**
 * Chrome restored inside a masked native caption line. Only the settings trigger stays
 * usable; menu/listbox panels and their items stay hidden with the caption text.
 */
export const CAPTION_CHROME_RESTORE_SELECTOR = [
  'button',
  'a[role~="button" i]',
  '[aria-haspopup]:not([aria-haspopup="false" i])',
].join(',');

/** Closed menu/listbox panels that must not be revealed by the restore rule. */
export const CAPTION_MENU_PANEL_RESTORE_SELECTOR = CAPTION_MENU_PANEL_SELECTOR;

/** Explicit "closed" markers used by players that unmount their menu panel after use. */
const CAPTION_MENU_PANEL_ATTRIBUTE_CLOSED_SELECTOR = [
  '[hidden]',
  '[aria-hidden="true" i]',
  '[style*="visibility: hidden" i]',
  '[style*="visibility:hidden" i]',
  '[style*="display: none" i]',
  '[style*="display:none" i]',
].join(',');

/** Players that keep the panel mounted and close it with a class instead of an attribute. */
const CAPTION_MENU_PANEL_CLASS_CLOSED_SELECTOR = [
  '[class*="closed" i]',
  '[class*="collapse" i]:not([class*="show" i])',
  '[class*="hidden" i]',
  '[class*="invisible" i]',
].join(',');

export const CAPTION_MENU_PANEL_CLOSED_SELECTOR = [
  CAPTION_MENU_PANEL_ATTRIBUTE_CLOSED_SELECTOR,
  `:is(${CAPTION_MENU_PANEL_CLASS_CLOSED_SELECTOR}):not([style*="visibility: visible" i]):not([style*="visibility:visible" i])`,
].join(',');

/** Settings wrappers often hold a heading even before the menu panel is mounted. */
const CAPTION_SETTINGS_WRAPPER_SELECTOR = [
  '[class*="settings" i]',
  '[id*="settings" i]',
  '[data-testid*="settings" i]',
].join(',');

/** A control that opens the settings menu, with or without a mounted panel. */
const CAPTION_SETTINGS_TRIGGER_SELECTOR = [
  '[aria-haspopup]:not([aria-haspopup="false" i])',
  '[aria-label*="setting" i]',
  '[aria-label*="subtitle" i]',
  '[aria-label*="caption" i]',
  '[title*="setting" i]',
  '[data-testid*="setting" i]',
  '[class*="setting" i]',
].join(',');

/** Words that appear on subtitle menus rather than in a spoken caption line. */
const CAPTION_MENU_LABEL_TOKENS = new Set([
  'auto',
  'automatic',
  'caption',
  'captions',
  'cc',
  'closed',
  'english',
  'japanese',
  'language',
  'none',
  'off',
  'on',
  'option',
  'options',
  'settings',
  'subtitle',
  'subtitles',
  'オン',
  'オフ',
  '日本語',
  '英語',
  '字幕',
  '設定',
  '言語',
]);

/**
 * One visible caption line from a generic player. Never joins multiple nodes (that
 * mixed YouTube auto-translate into the source). Drops target-language text.
 */
export function readGenericCaptionDom(
  root: ParentNode,
  options: { targetLanguage?: string; video?: HTMLVideoElement | null } = {},
): string {
  const target = options.targetLanguage ?? '';
  const candidates = queryReadableCaptionNodes(root, options.video ?? null)
    .map((node) => stripTargetLanguageFromCaption(captionTextWithoutChrome(node), target))
    .map((text) => text.trim())
    .filter((text) => text.length > 0 && !captionTextIsTargetLanguage(text, target));
  return candidates[0] ?? '';
}

/**
 * Mask the native caption nodes while the translated overlay is painted. The nodes stay
 * in the DOM (and readable here) but `NATIVE_HIDE_STYLE` hides them, so a site that paints
 * captions itself cannot show a second line next to the overlay.
 */
export function maskGenericCaptionDom(doc: Document, video: HTMLVideoElement | null): void {
  const root = genericCaptionMaskRoot(doc, video);
  if (!root) return;
  for (const node of queryMaskableCaptionNodes(root)) {
    markCaptionNode(node);
  }
}

const GENERIC_PLAYER_ROOT_SELECTOR = [
  '#movie_player',
  '#shorts-player',
  '.html5-video-player',
  '[data-testid="videoPlayer"]',
  '[data-testid="videoComponent"]',
  '[id*="player" i]',
  '[class*="player" i]',
  '[data-testid*="player" i]',
  '[role="dialog"]',
  '[aria-modal="true"]',
].join(',');

/**
 * Stable player boundary around the video. The old "first ancestor with a caption node"
 * walk pulled page copy (photo captions) into the mask when the player had no DOM
 * captions, and stopped at an inner wrapper when a player painted lines at two levels.
 * Use the player shell instead; when only the page body is available, mask nothing.
 */
function genericCaptionMaskRoot(doc: Document, video: HTMLVideoElement | null): ParentNode | null {
  if (!video) return null;
  const shell = captionOverlayRoot(doc, video);
  const player = video.parentElement?.closest(GENERIC_PLAYER_ROOT_SELECTOR) ?? null;
  const root = player && player.contains(shell) ? player : shell;
  if (root === doc.body || root === doc.documentElement) return null;
  return root;
}

const TEXT_NODE = 3;
const ELEMENT_NODE = 1;

/** Caption-like nodes that are neither the overlay nor inside interactive/menu chrome. */
function captionCandidateNodes(root: ParentNode): Element[] {
  if (!('querySelectorAll' in root)) return [];
  return [...root.querySelectorAll(CAPTION_NODE_SELECTOR)].filter(
    (node) => !node.closest(CAPTION_OVERLAY_HOST) && !node.closest(CAPTION_CHROME_SELECTOR),
  );
}

/**
 * Read candidates keep a caption container that also holds the settings control. The
 * menu labels are removed below so the container's own text stays the source line.
 * A wrapper whose remaining text is just menu labels is a settings panel, not a caption,
 * so skip it and rank captions inside the player above page-level copy.
 */
function queryReadableCaptionNodes(root: ParentNode, video: HTMLVideoElement | null): Element[] {
  const boundary = genericCaptionReadRoot(root, video);
  return captionCandidateNodes(root)
    .filter((node) => hasCaptionText(node) && !captionNodeIsSettingsOnly(node))
    .sort((a, b) => captionCandidateRank(a, boundary) - captionCandidateRank(b, boundary));
}

function genericCaptionReadRoot(
  root: ParentNode,
  video: HTMLVideoElement | null,
): ParentNode | null {
  const doc = captionRootDocument(root);
  const target = video ?? (root.querySelector('video') as HTMLVideoElement | null);
  if (!doc || !target) return null;
  return genericCaptionMaskRoot(doc, target);
}

function captionRootDocument(root: ParentNode): Document | null {
  if ('nodeType' in root && root.nodeType === 9) return root as Document;
  return 'ownerDocument' in root ? ((root as Node).ownerDocument ?? null) : null;
}

function captionCandidateRank(node: Element, boundary: ParentNode | null): number {
  // Keep document order for every node that survived the settings-only filter. A short
  // spoken token such as "Off" must not lose to a later line just because a settings
  // button shares its container; chrome detection already removed real menu labels.
  return boundary && !(boundary as Node).contains(node) ? 1 : 0;
}

/**
 * Mask candidates follow the same boundary. A settings-only wrapper has no text outside
 * chrome and drops out here, while a container with a real caption line stays maskable.
 */
function queryMaskableCaptionNodes(root: ParentNode): Element[] {
  return captionCandidateNodes(root).filter(
    (node) => hasCaptionText(node) && !captionNodeIsSettingsOnly(node),
  );
}

function hasCaptionText(node: Element): boolean {
  const length = captionTextWithoutChrome(node).length;
  return length >= 2 && length <= 240;
}

function captionNodeHasMenuPanel(node: Element): boolean {
  return node.querySelector(CAPTION_MENU_PANEL_SELECTOR) !== null;
}

function captionNodeHasPlayerSettingsTrigger(node: Element): boolean {
  const player = node.closest(GENERIC_PLAYER_ROOT_SELECTOR);
  return player?.querySelector(CAPTION_SETTINGS_TRIGGER_SELECTOR) != null;
}

/**
 * A settings wrapper whose only readable text is menu labels such as "Subtitles" or "CC".
 * A settings button next to the caption is not enough to drop a short spoken line ("Off"),
 * and a heading inside the wrapper is still a menu label rather than a spoken caption.
 */
function captionNodeIsSettingsOnly(node: Element): boolean {
  if (!captionTextIsMenuLabel(captionTextWithoutChrome(node))) return false;
  if (captionNodeLooksLikeSettingsLabel(node) && captionNodeHasPlayerSettingsTrigger(node)) {
    return true;
  }
  if (captionNodeHasMenuPanel(node)) return true;
  // Lazy panels are mounted only on click. A heading inside a known settings wrapper is
  // chrome even while the menu panel does not exist yet.
  if (node.closest(CAPTION_SETTINGS_WRAPPER_SELECTOR)) return true;
  if (node.querySelector(CAPTION_SETTINGS_TRIGGER_SELECTOR)) {
    if (captionNodeIsSpokenCaptionLine(node)) return false;
    if (captionNodeHasSettingsLabel(node)) return true;
    return true;
  }
  const nearbyTrigger =
    node.parentElement?.querySelector(CAPTION_SETTINGS_TRIGGER_SELECTOR) ?? null;
  if (nearbyTrigger) {
    if (captionNodeLooksLikeSettingsLabel(node)) return true;
    // Heading-only wrappers (e.g. `.subtitle-options`) sit beside the trigger, not inside it.
    if (captionNodeHasSettingsLabel(node) && !captionTextElements(node).includes(node)) {
      return true;
    }
  }
  // A heading inside the settings wrapper is still a menu label, not a spoken caption.
  let wrapper = node.parentElement?.closest(CAPTION_NODE_SELECTOR) ?? null;
  while (wrapper) {
    if (captionNodeHasMenuPanel(wrapper) || captionNodeHasSettingsLabel(wrapper)) return true;
    wrapper = wrapper.parentElement?.closest(CAPTION_NODE_SELECTOR) ?? null;
  }
  return false;
}

/** Caption row or co-located "Off", not a language label on a settings control bar. */
function captionNodeIsSpokenCaptionLine(node: Element): boolean {
  const marker =
    `${node.className} ${node.id} ${node.getAttribute('data-testid') ?? ''}`.toLowerCase();
  if (/\bcaptions\b/u.test(marker) && !/\bcontrol/u.test(marker)) return true;
  if (/\bcaption-line\b/u.test(marker) || /\bcaptions-display\b/u.test(marker)) return true;
  if (
    captionTextWithoutChrome(node).toLowerCase() === 'off' &&
    captionTextElements(node).includes(node)
  ) {
    return true;
  }
  return false;
}

const CAPTION_SETTINGS_LABEL_MARKER_RE = /(?:^|[\s_-])(?:heading|title)(?:$|[\s_-])/iu;

function captionNodeLooksLikeSettingsLabel(node: Element): boolean {
  const tag = node.tagName.toLowerCase();
  if (/^h[1-6]$/u.test(tag) || tag === 'label') return true;
  if (node.getAttribute('role') === 'heading') return true;
  return CAPTION_SETTINGS_LABEL_MARKER_RE.test(`${node.getAttribute('class') ?? ''} ${node.id}`);
}

function captionNodeHasSettingsLabel(node: Element): boolean {
  if (captionNodeLooksLikeSettingsLabel(node)) return true;
  return [...node.querySelectorAll('*')].some(
    (element) =>
      !element.closest(CAPTION_CHROME_SELECTOR) && captionNodeLooksLikeSettingsLabel(element),
  );
}

function captionTextIsMenuLabel(text: string): boolean {
  const tokens = text
    .toLowerCase()
    .split(/[\s:：,，·・/\\|()（）–—-]+/u)
    .filter((token) => token.length > 0);
  return tokens.length > 0 && tokens.every((token) => CAPTION_MENU_LABEL_TOKENS.has(token));
}

/**
 * Text inside a caption node, ignoring buttons, links, and menu/role chrome. Never use
 * the whole `textContent` here: a settings label must not become the source caption.
 */
function captionTextWithoutChrome(node: Element): string {
  const parts: string[] = [];
  const collect = (parent: Node): void => {
    for (const child of parent.childNodes) {
      if (child.nodeType === TEXT_NODE) {
        parts.push(child.nodeValue ?? '');
      } else if (
        child.nodeType === ELEMENT_NODE &&
        !(child as Element).matches(CAPTION_TEXT_CHROME_SELECTOR)
      ) {
        collect(child);
      }
    }
  };
  collect(node);
  return parts.join('').replace(/\s+/g, ' ').trim();
}

/**
 * Elements holding caption text directly, excluding any chrome subtree. The node itself is
 * included because a bare text node has no element to stamp.
 */
function captionTextElements(node: Element): Element[] {
  return [node, ...node.querySelectorAll('*')].filter(
    (element) =>
      !element.closest(CAPTION_TEXT_CHROME_SELECTOR) &&
      [...element.childNodes].some(
        (child) => child.nodeType === TEXT_NODE && (child.nodeValue ?? '').trim().length > 0,
      ),
  );
}

/**
 * Mark the native line. When the same container also holds a settings control, mark the
 * text elements so hiding the source line leaves the control usable. A direct text node
 * has no element of its own, so the container is marked; NATIVE_HIDE_STYLE restores chrome.
 */
function markCaptionNode(node: Element): void {
  if (!node.querySelector(CAPTION_CHROME_SELECTOR)) {
    markNativeCaption(node);
    return;
  }
  const textElements = captionTextElements(node);
  for (const element of textElements) markNativeCaption(element);
  if (textElements.length === 0) markNativeCaption(node);
}

function markNativeCaption(node: Element): void {
  if (!node.hasAttribute('data-sakutto-native-caption')) {
    node.setAttribute('data-sakutto-native-caption', '');
  }
}
