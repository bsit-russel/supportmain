/**
 * Overlay scrollbars. The browser's own bars are hidden in index.css and
 * this draws a slim bar on top of everything that scrolls: always visible and thin, wider while the
 * thing is being scrolled, pointed at or dragged, and thin again about a second after it stops.
 * Browsers can't animate a native bar's width, hence the drawn one. Setting "Use my browser's
 * scrollbars" (html[data-native-scrollbars]) hides these through CSS.
 */
const SETTLE_MS = 1000;
const MIN_THUMB = 24;
const EDGE_GAP = 2;
const SCAN_DELAY_MS = 250;
/** Overflow of a few pixels (rounding, focus rings) isn't worth a bar of its own. */
const OVERFLOW_SLACK = 6;
const MAX_WAIT_MS = 1000;

type Axis = 'x' | 'y';

interface Bar {
  el: Element;
  axis: Axis;
  rail: HTMLDivElement;
  thumb: HTMLDivElement;
  timer: number;
  pointerInside: boolean;
  dragging: boolean;
  /** Ancestors that clip this element (overflow not visible), read once per scan. */
  clips: HTMLElement[];
}

function scroller(el: Element): HTMLElement {
  return el === document.documentElement
    ? (document.scrollingElement as HTMLElement)
    : (el as HTMLElement);
}

function overflowsOn(el: Element, axis: Axis): boolean {
  const e = el as HTMLElement;
  const over =
    axis === 'y'
      ? e.scrollHeight > e.clientHeight + OVERFLOW_SLACK
      : e.scrollWidth > e.clientWidth + OVERFLOW_SLACK;
  if (!over) return false;
  if (el === document.documentElement) {
    // The page scrolls unless both html and body lock it.
    const locked = (n: Element) =>
      ['hidden', 'clip'].includes(
        axis === 'y' ? getComputedStyle(n).overflowY : getComputedStyle(n).overflowX,
      );
    return !(locked(document.documentElement) || locked(document.body));
  }
  const style = getComputedStyle(el);
  const value = axis === 'y' ? style.overflowY : style.overflowX;
  return value === 'auto' || value === 'scroll';
}

export function watchScrolling(): () => void {
  const bars = new Map<string, Bar>();
  const ids = new WeakMap<Element, number>();
  let nextId = 1;
  let frame = 0;
  let scanTimer = 0;
  let firstChange = 0;
  const watched = new WeakSet<Element>();
  const checked = new WeakSet<Element>();
  let sizes: ResizeObserver | null = null;
  const nativeOn = () => document.documentElement.hasAttribute('data-native-scrollbars');
  const keyOf = (el: Element, axis: Axis) => {
    let id = ids.get(el);
    if (!id) ids.set(el, (id = nextId++));
    return `${id}:${axis}`;
  };

  const setActive = (bar: Bar, active: boolean) => bar.rail.classList.toggle('is-active', active);
  const settleSoon = (bar: Bar) => {
    window.clearTimeout(bar.timer);
    bar.timer = window.setTimeout(() => {
      if (!bar.pointerInside && !bar.dragging) setActive(bar, false);
    }, SETTLE_MS);
  };
  const wake = (bar: Bar) => {
    setActive(bar, true);
    settleSoon(bar);
  };

  function create(el: Element, axis: Axis): Bar {
    const rail = document.createElement('div');
    rail.className = 'sm-sb';
    rail.dataset.axis = axis;
    rail.setAttribute('aria-hidden', 'true');
    const thumb = document.createElement('div');
    thumb.className = 'sm-sb-thumb';
    rail.appendChild(thumb);
    document.body.appendChild(rail);
    const clips: HTMLElement[] = [];
    let z = 0;
    for (let a = el.parentElement; a; a = a.parentElement) {
      const cs = getComputedStyle(a);
      if (cs.position !== 'static' && cs.zIndex !== 'auto') z = Math.max(z, Number(cs.zIndex) || 0);
      if (
        a !== document.body &&
        a !== document.documentElement &&
        (cs.overflowX !== 'visible' || cs.overflowY !== 'visible')
      )
        clips.push(a);
    }
    // Sit just above whatever layer holds the scrolling thing (dialogs, pop-ups), not above all.
    rail.style.zIndex = String(z + 1);
    const bar: Bar = {
      el,
      axis,
      rail,
      thumb,
      timer: 0,
      pointerInside: false,
      dragging: false,
      clips,
    };

    thumb.addEventListener('pointerenter', () => {
      bar.pointerInside = true;
      setActive(bar, true);
    });
    thumb.addEventListener('pointerleave', () => {
      bar.pointerInside = false;
      if (!bar.dragging) settleSoon(bar);
    });
    thumb.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      const target = scroller(el);
      const startPointer = axis === 'y' ? e.clientY : e.clientX;
      const startScroll = axis === 'y' ? target.scrollTop : target.scrollLeft;
      thumb.setPointerCapture(e.pointerId);
      bar.dragging = true;
      setActive(bar, true);
      const move = (m: PointerEvent) => {
        const view = axis === 'y' ? target.clientHeight : target.clientWidth;
        const total = axis === 'y' ? target.scrollHeight : target.scrollWidth;
        const length = Math.max(MIN_THUMB, (view * view) / total);
        const room = view - length;
        if (room <= 0) return;
        const delta =
          ((axis === 'y' ? m.clientY : m.clientX) - startPointer) * ((total - view) / room);
        if (axis === 'y') target.scrollTop = startScroll + delta;
        else target.scrollLeft = startScroll + delta;
      };
      const end = () => {
        bar.dragging = false;
        thumb.removeEventListener('pointermove', move);
        thumb.removeEventListener('pointerup', end);
        thumb.removeEventListener('pointercancel', end);
        thumb.removeEventListener('lostpointercapture', end);
        settleSoon(bar);
      };
      thumb.addEventListener('pointermove', move);
      thumb.addEventListener('pointerup', end);
      thumb.addEventListener('pointercancel', end);
      thumb.addEventListener('lostpointercapture', end, { once: true });
    });
    return bar;
  }

  function remove(key: string, bar: Bar) {
    window.clearTimeout(bar.timer);
    bar.rail.remove();
    bars.delete(key);
  }

  /** Finds what scrolls (cheap check first, computed style only when something overflows). */
  function scan() {
    if (nativeOn()) {
      for (const [key, bar] of [...bars]) remove(key, bar);
      return;
    }
    const seen = new Set<string>();
    const consider = (el: Element) => {
      for (const axis of ['y', 'x'] as Axis[]) {
        // A box can opt out of its vertical bar (the text preview, whose scroll map does the job).
        if (axis === 'y' && el instanceof HTMLElement && 'noYScrollbar' in el.dataset) continue;
        if (!overflowsOn(el, axis)) continue;
        const key = keyOf(el, axis);
        seen.add(key);
        if (!bars.has(key)) bars.set(key, create(el, axis));
      }
    };
    consider(document.documentElement);
    consider(document.body);
    for (const el of document.body.querySelectorAll('*')) {
      if (el.classList.contains('sm-sb') || el.classList.contains('sm-sb-thumb')) continue;
      const e = el as HTMLElement;
      if (e.scrollHeight > e.clientHeight + 1 || e.scrollWidth > e.clientWidth + 1) consider(el);
    }
    for (const [key, bar] of bars) if (!seen.has(key)) remove(key, bar);
    for (const bar of bars.values()) {
      for (const n of [bar.el, bar.el.firstElementChild])
        if (n && !watched.has(n)) {
          watched.add(n);
          sizes?.observe(n);
        }
    }
    schedulePosition();
  }

  interface Measure {
    bar: Bar;
    visible: boolean;
    top: number;
    left: number;
    clientW: number;
    clientH: number;
    at: number;
    length: number;
    clip: string;
  }

  /** Reads every measurement first, then writes every style, so layout is worked out once. */
  function position() {
    frame = 0;
    if (nativeOn()) return;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const out: Measure[] = [];
    for (const [key, bar] of [...bars]) {
      const { el, axis } = bar;
      if (el !== document.documentElement && !document.body.contains(el)) {
        remove(key, bar);
        continue;
      }
      const target = scroller(el);
      const root = el === document.documentElement || el === document.body;
      const rect = root ? { left: 0, top: 0, right: vw, bottom: vh } : el.getBoundingClientRect();
      const view = axis === 'y' ? target.clientHeight : target.clientWidth;
      const total = axis === 'y' ? target.scrollHeight : target.scrollWidth;
      const offset = axis === 'y' ? target.scrollTop : target.scrollLeft;
      const clientLeft = root ? 0 : (el as HTMLElement).clientLeft;
      const clientTop = root ? 0 : (el as HTMLElement).clientTop;
      const top = rect.top + clientTop;
      const left = rect.left + clientLeft;
      const clientW = target.clientWidth;
      const clientH = target.clientHeight;
      // The part of the viewport that is not cut off by a clipping ancestor.
      let vis = { l: 0, t: 0, r: vw, b: vh };
      for (const c of bar.clips) {
        const r = c.getBoundingClientRect();
        vis = {
          l: Math.max(vis.l, r.left),
          t: Math.max(vis.t, r.top),
          r: Math.min(vis.r, r.right),
          b: Math.min(vis.b, r.bottom),
        };
      }
      // The bar's own box.
      const bx = axis === 'y' ? left + clientW - EDGE_GAP - 6 : left;
      const by = axis === 'y' ? top : top + clientH - EDGE_GAP - 6;
      const bw = axis === 'y' ? 6 : clientW;
      const bh = axis === 'y' ? clientH : 6;
      const inside = bx + bw > vis.l && bx < vis.r && by + bh > vis.t && by < vis.b;
      const visible = total > view + OVERFLOW_SLACK && view > 24 && inside;
      const length = Math.max(MIN_THUMB, (view * view) / total);
      const travel = view - length;
      const at = total - view > 0 ? (offset / (total - view)) * travel : 0;
      const clip = `inset(${Math.max(0, vis.t - by)}px ${Math.max(0, bx + bw - vis.r)}px ${Math.max(0, by + bh - vis.b)}px ${Math.max(0, vis.l - bx)}px)`;
      out.push({ bar, visible, top, left, clientW, clientH, at, length, clip });
    }
    for (const m of out) {
      const { bar } = m;
      const rs = bar.rail.style;
      rs.display = m.visible ? '' : 'none';
      if (!m.visible) continue;
      rs.clipPath = m.clip;
      if (bar.axis === 'y') {
        rs.top = `${m.top}px`;
        rs.height = `${m.clientH}px`;
        rs.right = `${vw - (m.left + m.clientW) + EDGE_GAP}px`;
        bar.thumb.style.top = `${m.at}px`;
        bar.thumb.style.height = `${m.length}px`;
      } else {
        rs.left = `${m.left}px`;
        rs.width = `${m.clientW}px`;
        rs.bottom = `${vh - (m.top + m.clientH) + EDGE_GAP}px`;
        bar.thumb.style.left = `${m.at}px`;
        bar.thumb.style.width = `${m.length}px`;
      }
    }
  }
  function schedulePosition() {
    if (!frame) frame = requestAnimationFrame(position);
  }
  /** Rescans a moment after the page settles, but never later than MAX_WAIT after the first change. */
  function scheduleScan() {
    const now = Date.now();
    if (!firstChange) firstChange = now;
    window.clearTimeout(scanTimer);
    const wait = Math.max(0, Math.min(SCAN_DELAY_MS, firstChange + MAX_WAIT_MS - now));
    scanTimer = window.setTimeout(() => {
      firstChange = 0;
      scan();
    }, wait);
  }

  const onScroll = (e: Event) => {
    if (nativeOn()) return;
    const target = e.target;
    const el =
      target instanceof Element ? target : target === document ? document.documentElement : null;
    if (!el) return;
    let known = false;
    for (const axis of ['y', 'x'] as Axis[]) {
      const bar = bars.get(keyOf(el, axis));
      if (bar) {
        known = true;
        wake(bar);
      }
    }
    if (!known && !checked.has(el)) {
      checked.add(el);
      scheduleScan();
    }
    schedulePosition();
  };
  const onResize = () => {
    schedulePosition();
    scheduleScan();
  };

  // Scroll events don't bubble, but they can be caught on the way down.
  document.addEventListener('scroll', onScroll, { capture: true, passive: true });
  window.addEventListener('resize', onResize);
  const mutations = new MutationObserver((list) => {
    // The bars' own changes must not trigger another scan.
    if (list.every((m) => m.target instanceof Element && m.target.closest('.sm-sb'))) return;
    scheduleScan();
  });
  mutations.observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['class', 'style', 'hidden'],
  });
  // The browser's-own-scrollbars setting lives on <html>: react when it changes.
  const settings = new MutationObserver(() => (nativeOn() ? scan() : scheduleScan()));
  settings.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['data-native-scrollbars'],
  });
  sizes =
    typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => schedulePosition());
  sizes?.observe(document.body);
  scheduleScan();

  return () => {
    document.removeEventListener('scroll', onScroll, { capture: true });
    window.removeEventListener('resize', onResize);
    mutations.disconnect();
    settings.disconnect();
    sizes?.disconnect();
    window.clearTimeout(scanTimer);
    if (frame) cancelAnimationFrame(frame);
    for (const [key, bar] of [...bars]) remove(key, bar);
  };
}

/** Turns the slim scrollbars off (the browser's own are used) or back on for the whole page. */
export function applyNativeScrollbars(native: boolean): void {
  if (native) document.documentElement.setAttribute('data-native-scrollbars', '');
  else document.documentElement.removeAttribute('data-native-scrollbars');
}
