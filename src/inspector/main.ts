/**
 * Expo Map in-page inspector. Injected by the inspector proxy into the Expo
 * web app (only when loaded through the proxy). Connects back to the
 * extension over a same-origin WebSocket and, on request:
 *
 * - Inspect: hover highlights the component under the pointer (like React
 *   DevTools) and reports its component stack; click selects it (the app does
 *   not receive the click) and leaves inspect mode.
 * - Outline: draws a labelled box around every user component on screen.
 *
 * With both off, no listeners or observers are attached: zero cost.
 */
import {
  collectStack,
  fiberName,
  hostNodes,
  isHost,
  isUserFiber,
  rootOf,
  walkTree,
  type FiberLike,
  type StackEntry,
} from '../live/fiber';
import { WS_PATH, type FromPage, type InspectorConfig, type ToPage } from '../live/protocol';

declare global {
  interface Window {
    __EXPO_MAP__?: InspectorApi;
  }
}

interface InspectorApi {
  readonly connected: boolean;
  config: InspectorConfig;
  setConfig(c: Partial<InspectorConfig>): void;
  stackAt(x: number, y: number): StackEntry['row'][];
  outlineBoxes(): { name: string; x: number; y: number; w: number; h: number }[];
}

(() => {
  if (window.__EXPO_MAP__ || window.top === null) return;

  const config: InspectorConfig = { inspect: false, outline: false, showLibrary: false, userComponents: [] };
  let userNames = new Set<string>();
  let ws: WebSocket | undefined;
  let retries = 0;
  let seq = 0;

  // -------------------------------------------------------------------------
  // Connection
  // -------------------------------------------------------------------------

  const send = (m: FromPage): void => {
    if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(m));
  };

  function connect(): void {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const sock = new WebSocket(`${proto}//${location.host}${WS_PATH}`);
    ws = sock;
    sock.onopen = () => {
      retries = 0;
      send({ type: 'hello', href: location.href, title: document.title, userAgent: navigator.userAgent });
    };
    sock.onmessage = (e) => {
      let m: ToPage;
      try {
        m = JSON.parse(String(e.data));
      } catch {
        return;
      }
      onMessage(m);
    };
    sock.onclose = () => {
      ws = undefined;
      // The extension went away (panel closed): turn everything off.
      applyConfig({ inspect: false, outline: false });
      if (retries++ < 8) setTimeout(connect, Math.min(500 * 2 ** retries, 8000));
    };
  }

  function onMessage(m: ToPage): void {
    switch (m.type) {
      case 'config': {
        const { type: _t, ...c } = m;
        void _t;
        applyConfig(c);
        break;
      }
      case 'highlight':
        if (m.id === null) {
          if (!config.inspect) hideHighlight();
        } else {
          const e = lastStack[m.id];
          if (e) drawHighlight(e, true);
        }
        break;
      case 'navigate':
        location.assign(m.path);
        break;
    }
  }

  // Route changes (expo-router uses the History API).
  let lastHref = location.href;
  const reportRoute = (): void => {
    if (location.href === lastHref) return;
    lastHref = location.href;
    send({ type: 'route', href: location.href });
    if (config.outline) scheduleOutline();
  };
  for (const k of ['pushState', 'replaceState'] as const) {
    const orig = history[k];
    history[k] = function (this: History, ...args: Parameters<History['pushState']>) {
      const r = orig.apply(this, args);
      setTimeout(reportRoute, 0);
      return r;
    } as History['pushState'];
  }
  window.addEventListener('popstate', () => setTimeout(reportRoute, 0));

  // -------------------------------------------------------------------------
  // Fibers
  // -------------------------------------------------------------------------

  let fiberKey: string | undefined;
  function fiberOf(node: Node | null): FiberLike | undefined {
    for (let n: Node | null = node; n; n = n.parentNode) {
      const rec = n as unknown as Record<string, FiberLike>;
      if (!fiberKey || !(fiberKey in rec)) fiberKey = Object.keys(n).find((k) => k.startsWith('__reactFiber$')) ?? fiberKey;
      if (fiberKey && rec[fiberKey]) return rec[fiberKey];
    }
    return undefined;
  }

  const stackOpts = () => ({ userNames, showLibrary: config.showLibrary });

  function rectOf(f: FiberLike): DOMRect | undefined {
    let x1 = Infinity;
    let y1 = Infinity;
    let x2 = -Infinity;
    let y2 = -Infinity;
    for (const n of hostNodes(f)) {
      if (!(n instanceof Element)) continue;
      const r = n.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) continue;
      x1 = Math.min(x1, r.left);
      y1 = Math.min(y1, r.top);
      x2 = Math.max(x2, r.right);
      y2 = Math.max(y2, r.bottom);
    }
    return x1 === Infinity ? undefined : new DOMRect(x1, y1, x2 - x1, y2 - y1);
  }

  function stackFor(node: Element): StackEntry[] {
    const f = fiberOf(node);
    if (!f) return [];
    const entries = collectStack(f, stackOpts());
    for (const e of entries) {
      const r = rectOf(e.fiber);
      if (r) e.row.box = { w: Math.round(r.width), h: Math.round(r.height) };
    }
    return entries;
  }

  // -------------------------------------------------------------------------
  // Overlay (outside <body>, so the outline MutationObserver never sees it)
  // -------------------------------------------------------------------------

  let overlay: HTMLDivElement | undefined;
  function getOverlay(): HTMLDivElement {
    if (overlay?.isConnected) return overlay;
    overlay = document.createElement('div');
    overlay.setAttribute('data-expo-map', 'overlay');
    overlay.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647;font:11px/1.3 ui-monospace,Menlo,monospace;';
    document.documentElement.appendChild(overlay);
    return overlay;
  }

  const COLORS = ['#3b82f6', '#a855f7', '#10b981', '#f59e0b', '#ef4444', '#06b6d4', '#ec4899', '#84cc16'];

  let hl: { box: HTMLDivElement; label: HTMLDivElement } | undefined;
  function drawHighlight(e: StackEntry, fromPanel = false): void {
    const r = rectOf(e.fiber);
    if (!r) return;
    const o = getOverlay();
    if (!hl) {
      const box = document.createElement('div');
      const label = document.createElement('div');
      box.style.cssText = 'position:fixed;box-sizing:border-box;border:2px solid #3b82f6;background:rgba(59,130,246,.15);border-radius:2px;';
      label.style.cssText =
        'position:fixed;max-width:90vw;padding:3px 6px;border-radius:4px;background:#1e293b;color:#fff;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;box-shadow:0 2px 6px rgba(0,0,0,.3);';
      o.append(box, label);
      hl = { box, label };
    }
    const color = fromPanel ? '#f59e0b' : '#3b82f6';
    Object.assign(hl.box.style, { left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px`, borderColor: color, display: 'block' });
    hl.box.style.background = fromPanel ? 'rgba(245,158,11,.15)' : 'rgba(59,130,246,.15)';
    const at = lastStack.indexOf(e);
    const chain = lastStack
      .slice(at + 1, at + 4)
      .map((s) => s.row.name)
      .join(' ‹ ');
    hl.label.textContent = `${e.row.name}  ${Math.round(r.width)}×${Math.round(r.height)}${chain ? `  ‹ ${chain}` : ''}`;
    const top = r.top > 24 ? r.top - 22 : Math.min(r.bottom + 4, innerHeight - 22);
    Object.assign(hl.label.style, { left: `${Math.max(2, Math.min(r.left, innerWidth - 200))}px`, top: `${top}px`, display: 'block' });
  }

  function hideHighlight(): void {
    if (hl) {
      hl.box.style.display = 'none';
      hl.label.style.display = 'none';
    }
  }

  // -------------------------------------------------------------------------
  // Inspect mode
  // -------------------------------------------------------------------------

  let lastStack: StackEntry[] = [];
  let lastTop: FiberLike | undefined;
  let px = 0;
  let py = 0;
  let raf = 0;

  function inspectAt(x: number, y: number, reason: 'hover' | 'select'): void {
    const el = document.elementFromPoint(x, y);
    if (!el) return;
    const entries = stackFor(el);
    if (!entries.length) return;
    const top = entries[0].fiber;
    if (reason === 'hover' && (top === lastTop || top === lastTop?.alternate)) {
      drawHighlight(entries[0]);
      return;
    }
    lastTop = top;
    lastStack = entries;
    drawHighlight(entries[0]);
    send({ type: 'stack', reason, seq: ++seq, rows: entries.map((e) => e.row) });
  }

  // Throttled with a timer rather than requestAnimationFrame: rAF can stall in
  // a cross-origin iframe that is not repainting (e.g. the panel's iframe).
  const onMove = (e: PointerEvent): void => {
    px = e.clientX;
    py = e.clientY;
    if (!raf) {
      raf = window.setTimeout(() => {
        raf = 0;
        inspectAt(px, py, 'hover');
      }, 16);
    }
  };
  const swallow = (e: Event): void => {
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
  };
  const onClick = (e: MouseEvent): void => {
    swallow(e);
    lastTop = undefined;
    inspectAt(e.clientX, e.clientY, 'select');
    applyConfig({ inspect: false });
    send({ type: 'state', inspect: config.inspect, outline: config.outline });
  };
  const onKey = (e: KeyboardEvent): void => {
    if (e.key === 'Escape') {
      applyConfig({ inspect: false });
      send({ type: 'state', inspect: config.inspect, outline: config.outline });
    }
  };
  const onLeave = (): void => hideHighlight();

  const SWALLOWED = ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'touchstart', 'touchend'] as const;
  let inspecting = false;
  function setInspect(on: boolean): void {
    if (on === inspecting) return;
    inspecting = on;
    const m = on ? 'addEventListener' : 'removeEventListener';
    window[m]('pointermove', onMove as EventListener, true);
    window[m]('click', onClick as EventListener, true);
    window[m]('keydown', onKey as EventListener, true);
    document.documentElement[m]('pointerleave', onLeave);
    for (const t of SWALLOWED) window[m](t, swallow, true);
    document.documentElement.style.cursor = on ? 'crosshair' : '';
    if (!on) {
      if (raf) clearTimeout(raf);
      raf = 0;
      lastTop = undefined;
      hideHighlight();
    }
  }

  // -------------------------------------------------------------------------
  // Outline mode
  // -------------------------------------------------------------------------

  let outlineLayer: HTMLDivElement | undefined;
  let observer: MutationObserver | undefined;
  let outlineTimer = 0;
  let lastOutlineAt = 0;

  interface Box {
    name: string;
    x: number;
    y: number;
    w: number;
    h: number;
    depth: number;
  }

  function computeOutline(): Box[] {
    const anyEl = document.getElementById('root')?.firstElementChild ?? document.body.firstElementChild;
    const start = fiberOf(anyEl ?? null);
    const root = start && rootOf(start);
    if (!root) return [];
    const boxes: Box[] = [];
    const byRect = new Map<string, Box>();
    const depthOf = new Map<FiberLike, number>();
    walkTree(root, (f) => {
      const parentDepth = (f.return && depthOf.get(f.return)) ?? 0;
      let depth = parentDepth;
      const user = isUserFiber(f, userNames);
      const primitive = !user && config.showLibrary && !isHost(f) && isUserFiber(f._debugOwner, userNames);
      if (user || primitive) {
        const r = rectOf(f);
        // Skip hidden screens (inactive tabs are display:none) and off-screen boxes.
        if (r && r.width >= 2 && r.height >= 2 && r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth) {
          const key = `${Math.round(r.left)},${Math.round(r.top)},${Math.round(r.width)},${Math.round(r.height)}`;
          const name = fiberName(f) ?? '?';
          const same = byRect.get(key);
          if (same) {
            same.name = `${same.name} › ${name}`;
          } else if (boxes.length < 400) {
            depth = parentDepth + 1;
            const b = { name, x: r.left, y: r.top, w: r.width, h: r.height, depth };
            byRect.set(key, b);
            boxes.push(b);
          }
        }
        if (user) depth = Math.max(depth, parentDepth + 1);
      }
      depthOf.set(f, depth);
    });
    return boxes;
  }

  function drawOutline(): void {
    outlineTimer = 0;
    lastOutlineAt = performance.now();
    if (!config.outline) return;
    const boxes = computeOutline();
    const o = getOverlay();
    if (!outlineLayer?.isConnected) {
      outlineLayer = document.createElement('div');
      outlineLayer.setAttribute('data-expo-map', 'outline');
      o.prepend(outlineLayer);
    }
    const frag = document.createDocumentFragment();
    const labels = placeLabels(boxes);
    boxes.forEach((b, i) => {
      const color = COLORS[(b.depth - 1) % COLORS.length];
      const box = document.createElement('div');
      box.className = 'expo-map-outline';
      box.dataset.name = b.name;
      box.style.cssText = `position:fixed;box-sizing:border-box;left:${b.x}px;top:${b.y}px;width:${b.w}px;height:${b.h}px;border:1.5px solid ${color};border-radius:3px;`;
      const at = labels[i];
      if (at) {
        const label = document.createElement('div');
        label.textContent = b.name;
        label.style.cssText = `position:fixed;left:${at.x}px;top:${at.y}px;max-width:${Math.max(30, b.w)}px;padding:0 4px;box-sizing:border-box;background:${color};color:#fff;font-size:10px;line-height:14px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;border-radius:2px;opacity:.92;`;
        box.appendChild(label);
      }
      frag.appendChild(box);
    });
    outlineLayer.replaceChildren(frag);
    send({ type: 'outline', count: boxes.length, names: [...new Set(boxes.flatMap((b) => b.name.split(' › ')))] });
  }

  /**
   * Label positions that do not overlap: smaller (more specific) boxes choose
   * first, trying the top-left, top-right and bottom-left corners inside the
   * box, then stacking downwards. Labels that find no room are left out.
   */
  function placeLabels(boxes: Box[]): ({ x: number; y: number } | undefined)[] {
    const H = 14;
    const placed: { x: number; y: number; w: number }[] = [];
    const hits = (x: number, y: number, w: number): boolean =>
      placed.some((p) => x < p.x + p.w && p.x < x + w && y < p.y + H && p.y < y + H);
    const order = boxes.map((_, i) => i).sort((a, b) => boxes[a].w * boxes[a].h - boxes[b].w * boxes[b].h);
    const out: ({ x: number; y: number } | undefined)[] = [];
    for (const i of order) {
      const b = boxes[i];
      const w = Math.min(b.w, b.name.length * 6.1 + 8);
      const cands: [number, number][] = [
        [b.x, b.y],
        [b.x + b.w - w, b.y],
        [b.x, b.y + b.h - H],
      ];
      for (let k = 1; k * H < b.h - H && k < 8; k++) cands.push([b.x, b.y + k * H]);
      const spot = cands.find(([x, y]) => !hits(x, y, w) && y >= 0 && y + H <= b.y + b.h);
      if (spot) {
        placed.push({ x: spot[0], y: spot[1], w });
        out[i] = { x: spot[0], y: spot[1] };
      }
    }
    return out;
  }

  function scheduleOutline(): void {
    if (!config.outline || outlineTimer) return;
    const wait = Math.max(0, 120 - (performance.now() - lastOutlineAt));
    outlineTimer = window.setTimeout(drawOutline, wait);
  }

  let outlining = false;
  function setOutline(on: boolean): void {
    if (on === outlining) {
      if (on) scheduleOutline();
      return;
    }
    outlining = on;
    if (on) {
      observer = new MutationObserver(scheduleOutline);
      observer.observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true });
      window.addEventListener('scroll', scheduleOutline, { capture: true, passive: true });
      window.addEventListener('resize', scheduleOutline);
      scheduleOutline();
    } else {
      observer?.disconnect();
      observer = undefined;
      window.removeEventListener('scroll', scheduleOutline, { capture: true });
      window.removeEventListener('resize', scheduleOutline);
      if (outlineTimer) clearTimeout(outlineTimer);
      outlineTimer = 0;
      outlineLayer?.remove();
      outlineLayer = undefined;
    }
  }

  // -------------------------------------------------------------------------

  function applyConfig(c: Partial<InspectorConfig>): void {
    Object.assign(config, c);
    if (c.userComponents) userNames = new Set(c.userComponents);
    setInspect(config.inspect);
    setOutline(config.outline);
    if (!config.inspect && !config.outline && overlay && !hl) {
      overlay.remove();
      overlay = undefined;
    }
  }

  window.__EXPO_MAP__ = {
    get connected() {
      return ws?.readyState === WebSocket.OPEN;
    },
    config,
    setConfig: applyConfig,
    stackAt(x, y) {
      const el = document.elementFromPoint(x, y);
      return el ? stackFor(el).map((e) => e.row) : [];
    },
    outlineBoxes() {
      return computeOutline().map(({ name, x, y, w, h }) => ({ name, x, y, w, h }));
    },
  };

  try {
    connect();
  } catch (e) {
    console.warn('[expo-map] inspector could not connect', e);
  }
})();
