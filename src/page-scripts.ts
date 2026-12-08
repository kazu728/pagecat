export function takeThemeKey(binding: string): void {
  let taken = false;
  const take = (event: KeyboardEvent) => {
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  function typing(): boolean {
    let element = document.activeElement;
    while (element?.shadowRoot?.activeElement) element = element.shadowRoot.activeElement;
    return element?.matches(":read-write") ?? false;
  }
  window.addEventListener(
    "keydown",
    (event) => {
      taken = event.key === "t" && event.isTrusted && !event.ctrlKey && !typing();
      if (!taken) return;
      take(event);
      (globalThis as unknown as Record<string, (payload: string) => void>)[binding]!("");
    },
    true,
  );
  window.addEventListener("keyup", (event) => taken && event.key === "t" && take(event), true);
}

/**
 * Chrome on macOS opens a closed select's list on the arrow keys, and the list never shows in the
 * screencast. So the arrows step the value as Chrome does elsewhere.
 */
export function stepSelectByArrows(): void {
  const directions: Record<string, number> = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 };
  window.addEventListener("keydown", (event) => {
    const select = event.composedPath()[0];
    const direction = directions[event.key];
    if (!direction || !event.isTrusted || event.defaultPrevented || !(select instanceof HTMLSelectElement)) return;
    if (select.multiple || select.size > 1 || getComputedStyle(select).appearance === "base-select") return;
    event.preventDefault();
    const { options } = select;
    for (let i = select.selectedIndex + direction; i >= 0 && i < options.length; i += direction) {
      const option = options[i]!;
      if (option.matches(":disabled") || getComputedStyle(option).display === "none") continue;
      select.selectedIndex = i;
      select.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
      select.dispatchEvent(new Event("change", { bubbles: true }));
      return;
    }
  });
}

export function stopBounce(): void {
  if (window !== window.top) return;
  const style = new CSSStyleSheet();
  style.replaceSync(":where(:root) { overscroll-behavior: none }");
  document.adoptedStyleSheets.push(style);
}

export function restoreScroll(path: string, x: number, y: number, quietMs: number): void {
  if (window !== window.top || location.pathname !== path) return;
  const input = ["wheel", "mousedown", "keydown"];
  let loaded = false;
  let height = -1;
  let changedAt = 0;
  let frame = 0;
  const stop = () => {
    cancelAnimationFrame(frame);
    for (const type of input) removeEventListener(type, stop, true);
  };
  const step = (now: number) => {
    const current = document.scrollingElement?.scrollHeight ?? 0;
    if (current !== height) {
      height = current;
      changedAt = now;
    }
    scrollTo({ left: x, top: y, behavior: "instant" });
    const there = Math.abs(scrollX - x) < 1 && Math.abs(scrollY - y) < 1;
    if (loaded && (there || now - changedAt > quietMs)) stop();
    else frame = requestAnimationFrame(step);
  };
  addEventListener("load", () => (loaded = true), { once: true });
  for (const type of input) addEventListener(type, stop, true);
  frame = requestAnimationFrame(step);
}

export function reportLayout(binding: string, rescanMs: number, overlayScrollbarCss: number): void {
  if (window !== window.top) return;
  type Box = [x: number, y: number, width: number, height: number];
  const send = (payload: string) => (globalThis as unknown as Record<string, (payload: string) => void>)[binding]!(payload);
  const documentId = Math.random().toString(36).slice(2);
  const dark = matchMedia("(prefers-color-scheme: dark)");
  let fixed: Element[] = [];
  let sticky: { element: Element; top: number | null; bottom: number | null }[] = [];
  let scrollers: Element[] = [];
  let scanTimer: ReturnType<typeof setTimeout> | undefined;
  let scanMs = 0;
  let frame = 0;
  const resized = new ResizeObserver(report);

  const px = (value: string) => (value.endsWith("px") ? parseFloat(value) : null);
  const clips = (style: CSSStyleDeclaration) => ![style.overflowX, style.overflowY].every((o) => o === "visible" || o === "clip");

  function sticksToScreen(element: Element): boolean {
    for (let e = element.parentElement; e && e !== document.body && e !== document.documentElement; e = e.parentElement) {
      if (clips(getComputedStyle(e))) return false;
    }
    return true;
  }

  function scan(): void {
    scanTimer = undefined;
    if (!document.documentElement) return;
    resized.observe(document.documentElement);
    const started = performance.now();
    fixed = [];
    sticky = [];
    scrollers = [];
    for (const element of document.querySelectorAll("*")) {
      const style = getComputedStyle(element);
      if (style.position === "fixed") fixed.push(element);
      else if (style.position === "sticky" && sticksToScreen(element)) {
        sticky.push({ element, top: px(style.top), bottom: px(style.bottom) });
      }
      const scrolls = element !== document.documentElement && element !== document.body && /auto|scroll|overlay/.test(style.overflowY);
      if (scrolls || element instanceof HTMLIFrameElement || element instanceof HTMLTextAreaElement) scrollers.push(element);
    }
    scanMs = performance.now() - started;
    report();
  }

  function rescan(): void {
    scanTimer ??= setTimeout(scan, Math.max(rescanMs, scanMs * 10));
  }

  function shown(element: Element): Box | null {
    if (!element.isConnected || !element.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return null;
    const { x, y, width, height, right, bottom } = element.getBoundingClientRect();
    return width > 0 && height > 0 && right > 0 && bottom > 0 && x < innerWidth && y < innerHeight ? [x, y, width, height] : null;
  }

  function report(): void {
    frame ||= requestAnimationFrame(() => {
      frame = 0;
      const root = document.documentElement;
      if (!root) return;
      const scrolling = document.scrollingElement ?? root;
      const { clientWidth, clientHeight } = root;
      const layers: Box[] = [];
      for (const element of fixed) {
        const box = shown(element);
        if (box) layers.push(box);
      }
      for (const { element, top, bottom } of sticky) {
        const box = shown(element);
        const [, y, , height] = box ?? [0, 0, 0, 0];
        const stuck = (top !== null && Math.abs(y - top) < 0.5) || (bottom !== null && Math.abs(clientHeight - y - height - bottom) < 0.5);
        if (box && stuck) layers.push(box);
      }
      const [barWidth, barHeight] = [innerWidth - clientWidth || overlayScrollbarCss, innerHeight - clientHeight || overlayScrollbarCss];
      if (scrolling.scrollHeight > clientHeight) layers.push([innerWidth - barWidth, 0, barWidth, innerHeight]);
      if (scrolling.scrollWidth > clientWidth) layers.push([0, innerHeight - barHeight, innerWidth, barHeight]);
      const scrolled: Box[] = [];
      for (const element of scrollers) {
        if (!(element instanceof HTMLIFrameElement) && element.scrollHeight <= element.clientHeight) continue;
        const box = shown(element);
        if (box) scrolled.push(box);
      }
      const layout = {
        x: scrollX,
        y: scrollY,
        maxScrollY: scrolling.scrollHeight - clientHeight,
        layers,
        layersMove: sticky.length > 0,
        scrollers: scrolled,
        generation: [documentId, scrolling.scrollHeight, clientWidth, dark.matches, scrollX].join(" "),
      };
      send(JSON.stringify(layout));
    });
  }

  new MutationObserver(rescan).observe(document, { childList: true, subtree: true, attributes: true, characterData: true });
  addEventListener("scroll", report, { passive: true });
  addEventListener("resize", () => {
    report();
    rescan();
  });
  addEventListener("load", rescan);
  dark.addEventListener("change", rescan);
  rescan();
}
