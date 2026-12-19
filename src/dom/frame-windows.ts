/**
 * One capture listener on the window of each readable document: the page and its
 * same-origin frames.
 *
 * Script reaches a frame's window through a proxy that follows the frame's navigations, so
 * the window held for a document leads to the next page once the frame navigates. When that
 * page is cross-origin (an about:blank ad or embed slot that is later pointed at another
 * site), `addEventListener` and `removeEventListener` on the proxy throw SecurityError.
 *
 * Bindings are therefore kept per document. The listener went onto the window that showed
 * that document and goes away with it, so a document its frame no longer shows is forgotten
 * without touching the proxy. Whether the frame still shows it is read from the frame
 * element, never from the document: an old document's `defaultView` is null in Chrome but
 * is still the proxy in Firefox.
 */
export class FrameWindowListener {
  private readonly bound = new Map<Document, { view: Window; frame: Element | null }>();

  constructor(
    private readonly type: string,
    private readonly listener: EventListener,
  ) {}

  /** Listens on the windows of `documents` and lets go of every other document. */
  sync(documents: Iterable<Document>): void {
    const live = new Set(documents);
    for (const [doc, binding] of this.bound) {
      if (live.has(doc)) continue;
      this.bound.delete(doc);
      this.release(doc, binding.view, binding.frame);
    }
    for (const doc of live) {
      if (this.bound.has(doc)) continue;
      const view = doc.defaultView;
      if (!view) continue;
      view.addEventListener(this.type, this.listener, true);
      this.bound.set(doc, { view, frame: view.frameElement });
    }
  }

  clear(): void {
    for (const [doc, binding] of this.bound) this.release(doc, binding.view, binding.frame);
    this.bound.clear();
  }

  private release(doc: Document, view: Window, frame: Element | null): void {
    if (!isShownIn(doc, frame)) return;
    view.removeEventListener(this.type, this.listener, true);
  }
}

/**
 * Whether `frame` (the element a document's window had as `frameElement`, null for a
 * top-level window) still shows `doc`. `contentDocument` is null once the frame is gone or
 * shows another origin, and never throws.
 */
function isShownIn(doc: Document, frame: Element | null): boolean {
  if (!frame) return true;
  return (frame as Partial<HTMLIFrameElement>).contentDocument === doc;
}
