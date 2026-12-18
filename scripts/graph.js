/* ============================================================
 *  Maxicze's KumuLookAlike – the graph view (SVG + force layout)
 *  Kumu-like look: round elements with labels underneath, curved
 *  connections with arrows, focus and hover highlighting.
 * ============================================================ */

import { esc } from "./shared.js";

const SVGNS = "http://www.w3.org/2000/svg";
const BASE_R = 20;

function svg(tag, attrs = {}) {
  const el = document.createElementNS(SVGNS, tag);
  for (const [k, v] of Object.entries(attrs)) if (v !== undefined && v !== null) el.setAttribute(k, v);
  return el;
}

/** Outline of an element shape, centred on 0,0. */
export function shapePath(shape, r) {
  const poly = pts => `M${pts.map(p => `${p[0].toFixed(2)},${p[1].toFixed(2)}`).join("L")}Z`;
  switch (shape) {
    case "square": {
      const s = r * 0.9;
      return poly([[-s, -s], [s, -s], [s, s], [-s, s]]);
    }
    case "diamond":
      return poly([[0, -r * 1.2], [r * 1.2, 0], [0, r * 1.2], [-r * 1.2, 0]]);
    case "triangle":
      return poly([[0, -r * 1.25], [r * 1.15, r * 0.75], [-r * 1.15, r * 0.75]]);
    case "hexagon":
      return poly(Array.from({ length: 6 }, (_, i) => [Math.cos(Math.PI / 3 * i) * r * 1.08, Math.sin(Math.PI / 3 * i) * r * 1.08]));
    default:
      return `M${-r},0a${r},${r} 0 1,0 ${2 * r},0a${r},${r} 0 1,0 ${-2 * r},0Z`;
  }
}

/** Break a label into lines of about `width` characters (at most 3). */
function wrap(text, width = 16) {
  const words = String(text).split(/\s+/).filter(Boolean);
  const lines = [];
  let cur = "";
  for (const w of words) {
    if (cur && (cur + " " + w).length > width) {
      lines.push(cur);
      cur = w;
    } else cur = cur ? `${cur} ${w}` : w;
  }
  if (cur) lines.push(cur);
  if (lines.length > 3) {
    lines.length = 3;
    lines[2] += "…";
  }
  return lines;
}

export class GraphView {
  /**
   * @param {HTMLElement} container
   * @param {object} opts  editable, imageUrl(path), onSelect({kind,id}|null), onCreate(x,y),
   *                       onConnect(fromId,toId), onPositions(changes), onFocusChange(), onZoom(k)
   */
  constructor(container, opts = {}) {
    this.container = container;
    this.opts = opts;
    this.map = null;
    this.nodes = new Map();
    this.links = [];
    this.selected = new Set();
    this.focus = null;
    this.paused = false;
    this.hiddenTypes = new Set();
    this.tagFilter = "";
    this.k = 1;
    this.tx = 0;
    this.ty = 0;
    this.alpha = 0;
    this.raf = null;
    this.connectMode = false;

    this.svg = svg("svg", { class: "rm-svg" });
    this.defs = svg("defs");
    this.root = svg("g", { class: "rm-root" });
    this.linkLayer = svg("g", { class: "rm-links" });
    this.labelLayer = svg("g", { class: "rm-link-labels" });
    this.nodeLayer = svg("g", { class: "rm-nodes" });
    this.ghost = svg("path", { class: "rm-ghost", d: "" });
    this.root.append(this.linkLayer, this.labelLayer, this.ghost, this.nodeLayer);
    this.svg.append(this.defs, this.root);
    container.append(this.svg);

    this.#bind();
    this.resizeObserver = new ResizeObserver(() => (this.userMoved ? this.#applyTransform() : this.fit(false)));
    this.resizeObserver.observe(container);
  }

  destroy() {
    cancelAnimationFrame(this.raf);
    this.resizeObserver.disconnect();
    this.svg.remove();
  }

  /* ---------- data ---------- */

  /** Show a (visible) map. Keeps positions of known elements unless the data moved them. */
  setData(map, { keepView = true } = {}) {
    const first = !this.map;
    this.map = map;
    const types = new Map(map.elementTypes.map(t => [t.id, t]));
    this.ctypes = new Map(map.connectionTypes.map(t => [t.id, t]));
    const old = this.nodes;
    this.nodes = new Map();
    const degree = new Map();
    for (const c of map.connections) {
      degree.set(c.from, (degree.get(c.from) ?? 0) + 1);
      degree.set(c.to, (degree.get(c.to) ?? 0) + 1);
    }
    let missing = 0;
    for (const e of map.elements) {
      const prev = old.get(e.id);
      const type = types.get(e.type);
      const deg = degree.get(e.id) ?? 0;
      const scale = (e.size || 1) * (map.sizeByDegree ? 0.8 + Math.sqrt(deg) * 0.35 : 1);
      const n = {
        id: e.id,
        el: e,
        type,
        r: BASE_R * scale,
        color: e.color || type?.color || "#8a8f98",
        shape: type?.shape ?? "circle",
        degree: deg,
        x: e.x,
        y: e.y,
        vx: 0,
        vy: 0,
        fixed: e.fixed
      };
      if (prev && prev.dragging) Object.assign(n, { x: prev.x, y: prev.y, dragging: true });
      else if (n.x == null || n.y == null) {
        if (prev && prev.x != null) Object.assign(n, { x: prev.x, y: prev.y });
        else {
          n.x = null;
          missing++;
        }
      }
      this.nodes.set(e.id, n);
    }
    // Place new elements next to a neighbour, or on a spiral around the centre.
    let i = 0;
    for (const n of this.nodes.values()) {
      if (n.x != null) continue;
      const nb = map.connections.map(c => (c.from === n.id ? c.to : c.to === n.id ? c.from : null))
        .map(id => this.nodes.get(id)).find(m => m && m.x != null);
      const a = i * 2.4;
      const d = nb ? 90 : 40 + 28 * Math.sqrt(i);
      n.x = (nb?.x ?? 0) + Math.cos(a) * d;
      n.y = (nb?.y ?? 0) + Math.sin(a) * d;
      i++;
    }
    this.links = map.connections.map(c => ({ c, s: this.nodes.get(c.from), t: this.nodes.get(c.to), type: this.ctypes.get(c.type) }))
      .filter(l => l.s && l.t);
    // Pairs drawn both ways bend apart; a lone connection may be straight.
    const pairKey = l => [l.c.from, l.c.to].sort().join("|");
    const pairs = new Map();
    for (const l of this.links) pairs.set(pairKey(l), (pairs.get(pairKey(l)) ?? 0) + 1);
    for (const l of this.links) l.multi = pairs.get(pairKey(l)) > 1;

    const known = new Set([...this.nodes.keys(), ...map.connections.map(c => c.id)]);
    for (const id of [...this.selected]) if (!known.has(id)) this.selected.delete(id);
    if (this.focus) {
      this.focus.ids = this.focus.ids.filter(id => this.nodes.has(id));
      if (!this.focus.ids.length) this.focus = null;
    }
    this.#build();
    if (missing) {
      if (first) this.fitOnSettle = true;
      this.relayout(missing === this.nodes.size ? 1 : 0.5);
    }
    if (first || !keepView) requestAnimationFrame(() => this.fit(false));
  }

  /* ---------- drawing ---------- */

  #build() {
    this.defs.replaceChildren();
    this.linkLayer.replaceChildren();
    this.labelLayer.replaceChildren();
    this.nodeLayer.replaceChildren();
    for (const l of this.links) {
      const g = svg("g", { class: "rm-link", "data-id": l.c.id });
      const color = l.type?.color ?? "#9aa0a6";
      const style = l.type?.style ?? "solid";
      l.hit = svg("path", { class: "rm-link-hit" });
      l.path = svg("path", { class: `rm-link-line ${style}`, stroke: color });
      l.heads = svg("path", { class: "rm-link-head", fill: color });
      g.append(l.hit, l.path, l.heads);
      this.linkLayer.append(g);
      l.g = g;
      if (l.c.label) {
        l.label = svg("text", { class: "rm-link-label", "data-id": l.c.id });
        l.label.textContent = l.c.label;
        this.labelLayer.append(l.label);
      }
    }
    for (const n of this.nodes.values()) {
      const g = svg("g", { class: "rm-node", "data-id": n.id });
      const d = shapePath(n.shape, n.r);
      g.append(svg("path", { class: "rm-node-halo", d: shapePath(n.shape, n.r + 6) }));
      g.append(svg("path", { class: "rm-node-shape", d, fill: n.color }));
      if (n.el.image) {
        const clipId = `rm-clip-${n.id}`;
        const cp = svg("clipPath", { id: clipId });
        cp.append(svg("path", { d: shapePath(n.shape, n.r - 2) }));
        this.defs.append(cp);
        const s = n.r * 2.5;
        const img = svg("image", { href: this.opts.imageUrl?.(n.el.image) ?? n.el.image, x: -s / 2, y: -s / 2, width: s, height: s, preserveAspectRatio: "xMidYMid slice", "clip-path": `url(#${clipId})` });
        g.append(img);
        g.append(svg("path", { class: "rm-node-ring", d, stroke: n.color }));
      }
      const lines = wrap(n.el.label || "…");
      const text = svg("text", { class: "rm-node-label", y: n.r * (n.shape === "diamond" ? 1.2 : n.shape === "triangle" ? 0.75 : 1) + 15 });
      lines.forEach((line, i) => {
        const ts = svg("tspan", { x: 0, dy: i ? "1.15em" : 0 });
        ts.textContent = line;
        text.append(ts);
      });
      g.append(text);
      const title = svg("title");
      title.textContent = n.el.label + (n.type ? ` (${n.type.name})` : "");
      g.append(title);
      this.nodeLayer.append(g);
      n.g = g;
    }
    this.#applyClasses();
    this.#draw();
  }

  #edgeGeom(l) {
    const { s, t } = l;
    const dx = t.x - s.x;
    const dy = t.y - s.y;
    const len = Math.hypot(dx, dy) || 1;
    const bend = this.map.curved || l.multi ? 0.16 : 0;
    const cx = (s.x + t.x) / 2 - (dy / len) * len * bend;
    const cy = (s.y + t.y) / 2 + (dx / len) * len * bend;
    const dir = l.c.direction || l.type?.direction || "directed";
    const pad = 3;
    const ux1 = cx - s.x, uy1 = cy - s.y, l1 = Math.hypot(ux1, uy1) || 1;
    const ux2 = cx - t.x, uy2 = cy - t.y, l2 = Math.hypot(ux2, uy2) || 1;
    const sr = s.r * (s.shape === "diamond" || s.shape === "triangle" ? 1.15 : 1) + pad;
    const tr = t.r * (t.shape === "diamond" || t.shape === "triangle" ? 1.15 : 1) + pad;
    const x1 = s.x + (ux1 / l1) * sr, y1 = s.y + (uy1 / l1) * sr;
    const x2 = t.x + (ux2 / l2) * tr, y2 = t.y + (uy2 / l2) * tr;
    return { x1, y1, x2, y2, cx, cy, dir, a1: [ux1 / l1, uy1 / l1], a2: [ux2 / l2, uy2 / l2] };
  }

  #draw() {
    for (const n of this.nodes.values()) n.g?.setAttribute("transform", `translate(${n.x.toFixed(1)},${n.y.toFixed(1)})`);
    for (const l of this.links) {
      const g = this.#edgeGeom(l);
      const head = (x, y, ux, uy) => {
        // ux,uy point from the tip back along the line.
        const L = 11, W = 5;
        const bx = x + ux * L, by = y + uy * L;
        return `M${x.toFixed(1)},${y.toFixed(1)}L${(bx - uy * W).toFixed(1)},${(by + ux * W).toFixed(1)}L${(bx + uy * W).toFixed(1)},${(by - ux * W).toFixed(1)}Z`;
      };
      let x1 = g.x1, y1 = g.y1, x2 = g.x2, y2 = g.y2;
      let heads = "";
      if (g.dir === "directed" || g.dir === "mutual") {
        heads += head(g.x2, g.y2, g.a2[0], g.a2[1]);
        x2 += g.a2[0] * 8;
        y2 += g.a2[1] * 8;
      }
      if (g.dir === "mutual") {
        heads += head(g.x1, g.y1, g.a1[0], g.a1[1]);
        x1 += g.a1[0] * 8;
        y1 += g.a1[1] * 8;
      }
      const d = `M${x1.toFixed(1)},${y1.toFixed(1)}Q${g.cx.toFixed(1)},${g.cy.toFixed(1)} ${x2.toFixed(1)},${y2.toFixed(1)}`;
      l.path.setAttribute("d", d);
      l.hit.setAttribute("d", d);
      l.heads.setAttribute("d", heads);
      if (l.label) {
        const mx = 0.25 * l.s.x + 0.5 * g.cx + 0.25 * l.t.x;
        const my = 0.25 * l.s.y + 0.5 * g.cy + 0.25 * l.t.y;
        l.label.setAttribute("x", mx.toFixed(1));
        l.label.setAttribute("y", (my - 4).toFixed(1));
      }
    }
  }

  /** Classes for selection, focus, filters and hover. */
  #applyClasses() {
    const visible = this.#filteredIds();
    const focusSet = this.focus ? this.neighbourhood(this.focus.ids, this.focus.degree) : null;
    const hover = this.hover ? this.neighbourhood(this.hover, 1) : null;
    for (const n of this.nodes.values()) {
      if (!n.g) continue;
      const shown = visible.has(n.id);
      n.g.classList.toggle("rm-hidden", !shown);
      n.g.classList.toggle("rm-dim", shown && !!focusSet && !focusSet.has(n.id));
      n.g.classList.toggle("rm-fade", shown && !!hover && !hover.has(n.id));
      n.g.classList.toggle("rm-selected", this.selected.has(n.id));
      n.g.classList.toggle("rm-focus-root", !!this.focus?.ids.includes(n.id));
      n.g.classList.toggle("rm-pinned", !!n.fixed && !!this.opts.editable);
    }
    for (const l of this.links) {
      if (!l.g) continue;
      const shown = visible.has(l.s.id) && visible.has(l.t.id);
      const inFocus = !focusSet || (focusSet.has(l.s.id) && focusSet.has(l.t.id));
      const inHover = !hover || l.s.id === this.hover || l.t.id === this.hover;
      for (const el of [l.g, l.label].filter(Boolean)) {
        el.classList.toggle("rm-hidden", !shown);
        el.classList.toggle("rm-dim", shown && !inFocus);
        el.classList.toggle("rm-fade", shown && !inHover);
        el.classList.toggle("rm-selected", this.selected.has(l.c.id));
      }
    }
  }

  #filteredIds() {
    const tag = this.tagFilter.toLowerCase();
    const ids = new Set();
    for (const n of this.nodes.values()) {
      if (n.type && this.hiddenTypes.has(n.type.id)) continue;
      if (!n.type && this.hiddenTypes.has("__none")) continue;
      if (tag && !n.el.tags.some(t => t.toLowerCase() === tag)) continue;
      ids.add(n.id);
    }
    return ids;
  }

  /** Element ids within `degree` steps of the given element(s) (ignoring direction). */
  neighbourhood(ids, degree = 1) {
    ids = Array.isArray(ids) ? ids : [ids];
    const out = new Set(ids);
    let frontier = [...ids];
    for (let d = 0; d < degree; d++) {
      const next = [];
      for (const l of this.links) {
        for (const [a, b] of [[l.s.id, l.t.id], [l.t.id, l.s.id]]) {
          if (frontier.includes(a) && !out.has(b)) {
            out.add(b);
            next.push(b);
          }
        }
      }
      frontier = next;
    }
    return out;
  }

  /** Element ids that pass the type and tag filters. */
  visibleIds() {
    return this.#filteredIds();
  }

  refreshClasses() {
    this.#applyClasses();
  }

  /* ---------- selection / focus / filters ---------- */

  /** Show these items as selected: a list of {kind,id} (or one item, or null). */
  select(list, { center = false } = {}) {
    list = !list ? [] : Array.isArray(list) ? list : [list];
    this.selected = new Set(list.map(x => x.id));
    this.#applyClasses();
    const last = list.at(-1);
    if (center && last?.kind === "element") this.centerOn(last.id);
  }

  /** Focus on element(s): only they and their neighbours up to `degree` steps stay bright. */
  setFocus(ids, degree = 1, { fit = true } = {}) {
    ids = !ids ? [] : Array.isArray(ids) ? ids : [ids];
    ids = ids.filter(id => this.nodes.has(id));
    this.focus = ids.length ? { ids, degree: Math.max(0, Math.min(9, degree)) } : null;
    this.#applyClasses();
    this.opts.onFocusChange?.(this.focus);
    if (this.focus && fit) this.fit(true, this.neighbourhood(ids, this.focus.degree));
  }

  /** Add an element to the focus (Kumu: click and hold). */
  extendFocus(id) {
    const ids = this.focus ? [...new Set([...this.focus.ids, id])] : [id];
    this.setFocus(ids, this.focus?.degree ?? 1, { fit: false });
  }

  panBy(dx, dy) {
    this.userMoved = true;
    this.#animateTo(this.k, this.tx + dx, this.ty + dy, true);
  }

  /** Space: stop or resume the force layout. */
  togglePause() {
    this.paused = !this.paused;
    if (this.paused) {
      cancelAnimationFrame(this.raf);
      this.raf = null;
      this.#commitPositions();
    } else if (this.alpha > 0.004) this.relayout(this.alpha);
    return this.paused;
  }

  /**
   * Push apart overlapping elements and/or labels (Kumu: O, Alt+O, Shift+Alt+O).
   * mode "both" – neither elements nor labels overlap; "labels" – labels may not overlap;
   * "elements" – elements may not overlap.
   */
  removeOverlap(mode = "both") {
    const nodes = [...this.nodes.values()].filter(n => this.#filteredIds().has(n.id));
    const box = n => {
      const lines = Math.min(3, Math.ceil((n.el.label || "…").length / 16));
      const w = Math.min(16, (n.el.label || "…").length) * 7 + 6;
      const nodeBox = [n.x - n.r - 3, n.y - n.r - 3, n.x + n.r + 3, n.y + n.r + 3];
      const labelBox = [n.x - w / 2, n.y + n.r + 10, n.x + w / 2, n.y + n.r + 14 + lines * 14];
      if (mode === "elements") return nodeBox;
      if (mode === "labels") return labelBox;
      return [Math.min(nodeBox[0], labelBox[0]), nodeBox[1], Math.max(nodeBox[2], labelBox[2]), labelBox[3]];
    };
    for (let pass = 0; pass < 120; pass++) {
      let moved = false;
      for (let i = 0; i < nodes.length; i++) {
        for (let j = i + 1; j < nodes.length; j++) {
          const p = nodes[i], q = nodes[j];
          const a = box(p), b = box(q);
          const ox = Math.min(a[2], b[2]) - Math.max(a[0], b[0]);
          const oy = Math.min(a[3], b[3]) - Math.max(a[1], b[1]);
          if (ox <= 0 || oy <= 0) continue;
          moved = true;
          // Moving pinned elements is fine here (the user asked for it); split the push evenly.
          const wp = 0.5, wq = 0.5;
          if (ox < oy) {
            const dir = p.x <= q.x ? -1 : 1;
            p.x += dir * (ox + 1) * wp;
            q.x -= dir * (ox + 1) * wq;
          } else {
            const dir = p.y <= q.y ? -1 : 1;
            p.y += dir * (oy + 1) * wp;
            q.y -= dir * (oy + 1) * wq;
          }
        }
      }
      if (!moved) break;
    }
    this.#draw();
    this.#commitPositions();
  }

  setFilters({ hiddenTypes, tag } = {}) {
    if (hiddenTypes) this.hiddenTypes = new Set(hiddenTypes);
    if (tag !== undefined) this.tagFilter = tag;
    this.#applyClasses();
  }

  /* ---------- view transform ---------- */

  #applyTransform() {
    this.root.setAttribute("transform", `translate(${this.tx.toFixed(1)},${this.ty.toFixed(1)}) scale(${this.k.toFixed(4)})`);
    this.svg.classList.toggle("rm-far", this.k < 0.45);
    this.opts.onZoom?.(this.k);
  }

  zoomBy(factor, px, py) {
    const rect = this.svg.getBoundingClientRect();
    px ??= rect.width / 2;
    py ??= rect.height / 2;
    const k = Math.min(4, Math.max(0.08, this.k * factor));
    const f = k / this.k;
    this.tx = px - (px - this.tx) * f;
    this.ty = py - (py - this.ty) * f;
    this.k = k;
    this.#applyTransform();
  }

  /** Fit all (or the given) elements into view. */
  fit(animate = true, ids = null) {
    const rect = this.svg.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const visible = this.#filteredIds();
    const list = [...this.nodes.values()].filter(n => visible.has(n.id) && (!ids || ids.has(n.id)));
    if (!list.length) {
      this.#animateTo(1, rect.width / 2, rect.height / 2, animate);
      return;
    }
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const n of list) {
      x0 = Math.min(x0, n.x - n.r);
      y0 = Math.min(y0, n.y - n.r);
      x1 = Math.max(x1, n.x + n.r);
      y1 = Math.max(y1, n.y + n.r + 40);
    }
    const pad = 60;
    const k = Math.min(1.6, Math.max(0.08, Math.min((rect.width - pad * 2) / (x1 - x0 || 1), (rect.height - pad * 2) / (y1 - y0 || 1))));
    this.#animateTo(k, rect.width / 2 - ((x0 + x1) / 2) * k, rect.height / 2 - ((y0 + y1) / 2) * k, animate);
  }

  centerOn(id) {
    const n = this.nodes.get(id);
    if (!n) return;
    const rect = this.svg.getBoundingClientRect();
    const k = Math.max(this.k, 0.9);
    this.#animateTo(k, rect.width / 2 - n.x * k, rect.height / 2 - n.y * k, true);
  }

  #animateTo(k, tx, ty, animate) {
    cancelAnimationFrame(this.viewRaf);
    if (!animate) {
      Object.assign(this, { k, tx, ty });
      this.#applyTransform();
      return;
    }
    const from = { k: this.k, tx: this.tx, ty: this.ty };
    const t0 = performance.now();
    const step = now => {
      const p = Math.min(1, (now - t0) / 350);
      const e = 1 - Math.pow(1 - p, 3);
      this.k = from.k + (k - from.k) * e;
      this.tx = from.tx + (tx - from.tx) * e;
      this.ty = from.ty + (ty - from.ty) * e;
      this.#applyTransform();
      if (p < 1) this.viewRaf = requestAnimationFrame(step);
    };
    this.viewRaf = requestAnimationFrame(step);
  }

  toWorld(clientX, clientY) {
    const rect = this.svg.getBoundingClientRect();
    return { x: (clientX - rect.left - this.tx) / this.k, y: (clientY - rect.top - this.ty) / this.k };
  }

  /* ---------- force layout ---------- */

  /** Start (or restart) the layout. `unpin` frees all pinned elements first. */
  relayout(alpha = 1, { unpin = false } = {}) {
    if (unpin) for (const n of this.nodes.values()) n.fixed = false;
    this.alpha = Math.max(this.alpha, alpha);
    this.moved = true;
    // A fresh map: settle most of the layout at once, then animate the rest.
    if (alpha >= 1 && !this.raf) for (let i = 0; i < 120 && this.alpha > 0.05; i++) this.#step();
    if (!this.raf && !this.paused) {
      this.lastTick = performance.now();
      this.raf = requestAnimationFrame(() => this.#tick());
    }
  }

  /** One animation frame: as many layout steps as the time since the last frame needs,
   *  so the layout ends on time even when the browser slows down a background tab. */
  #tick() {
    this.raf = null;
    if (this.paused) return;
    const now = performance.now();
    const steps = Math.min(120, Math.max(1, Math.round((now - (this.lastTick ?? now)) / 16)));
    this.lastTick = now;
    for (let i = 0; i < steps && this.alpha > 0.004; i++) this.#step();
    this.#draw();
    if (this.alpha > 0.004) this.raf = requestAnimationFrame(() => this.#tick());
    else {
      this.alpha = 0;
      if (this.fitOnSettle) {
        this.fitOnSettle = false;
        this.fit(true);
      }
      this.#commitPositions();
    }
  }

  #step() {
    const nodes = [...this.nodes.values()];
    const a = this.alpha;
    // Repulsion between all elements.
    for (let i = 0; i < nodes.length; i++) {
      const p = nodes[i];
      for (let j = i + 1; j < nodes.length; j++) {
        const q = nodes[j];
        let dx = q.x - p.x, dy = q.y - p.y;
        let l2 = dx * dx + dy * dy;
        if (l2 < 1) {
          dx = Math.random() - 0.5;
          dy = Math.random() - 0.5;
          l2 = 1;
        }
        if (l2 > 640000) continue;
        const w = (-900 * a) / l2;
        p.vx += dx * w;
        p.vy += dy * w;
        q.vx -= dx * w;
        q.vy -= dy * w;
        // Keep a gap for the labels.
        const min = p.r + q.r + 34;
        const l = Math.sqrt(l2);
        if (l < min) {
          const push = ((min - l) / l) * 0.5;
          p.vx -= dx * push * 0.5;
          p.vy -= dy * push * 0.5;
          q.vx += dx * push * 0.5;
          q.vy += dy * push * 0.5;
        }
      }
    }
    // Springs along connections.
    for (const lk of this.links) {
      const { s, t } = lk;
      if (s === t) continue;
      const dx = t.x + t.vx - s.x - s.vx;
      const dy = t.y + t.vy - s.y - s.vy;
      const l = Math.hypot(dx, dy) || 1;
      const want = 130 + s.r + t.r;
      const k = ((l - want) / l) * a * (1 / Math.min(Math.max(s.degree, 1), Math.max(t.degree, 1))) * 0.7;
      const bias = s.degree / ((s.degree + t.degree) || 1);
      t.vx -= dx * k * bias;
      t.vy -= dy * k * bias;
      s.vx += dx * k * (1 - bias);
      s.vy += dy * k * (1 - bias);
    }
    // Gentle pull to the centre.
    for (const n of nodes) {
      const pull = n.degree ? 0.012 : 0.04;
      n.vx -= n.x * pull * a;
      n.vy -= n.y * pull * a;
    }
    for (const n of nodes) {
      if (n.fixed || n.dragging) {
        n.vx = n.vy = 0;
        continue;
      }
      n.vx *= 0.55;
      n.vy *= 0.55;
      n.x += n.vx;
      n.y += n.vy;
    }
    this.alpha *= 0.975;
  }

  /** Tell the owner where the elements ended up (editors save it). */
  #commitPositions(onlyIds = null) {
    if (!this.opts.onPositions) return;
    const changes = {};
    for (const n of this.nodes.values()) {
      if (onlyIds && !onlyIds.includes(n.id)) continue;
      const x = Math.round(n.x), y = Math.round(n.y);
      if (x !== n.el.x || y !== n.el.y || !!n.fixed !== !!n.el.fixed) changes[n.id] = { x, y, fixed: !!n.fixed };
    }
    if (Object.keys(changes).length) this.opts.onPositions(changes);
  }

  togglePin(id) {
    const n = this.nodes.get(id);
    if (!n) return;
    n.fixed = !n.fixed;
    this.#applyClasses();
    this.#commitPositions([id]);
    if (!n.fixed) this.relayout(0.3);
  }

  /* ---------- pointer handling ---------- */

  #bind() {
    const el = this.svg;
    let drag = null;
    const HOLD_MS = 550;

    el.addEventListener("wheel", ev => {
      ev.preventDefault();
      const rect = el.getBoundingClientRect();
      this.userMoved = true;
      this.zoomBy(Math.exp(-ev.deltaY * (ev.deltaMode ? 0.05 : 0.0015)), ev.clientX - rect.left, ev.clientY - rect.top);
    }, { passive: false });

    el.addEventListener("pointerdown", ev => {
      if (ev.button !== 0 && ev.pointerType === "mouse") return;
      const nodeEl = ev.target.closest(".rm-node");
      const linkEl = ev.target.closest(".rm-link, .rm-link-label");
      const p = this.toWorld(ev.clientX, ev.clientY);
      const base = { sx: ev.clientX, sy: ev.clientY, moved: false, shift: ev.shiftKey, alt: ev.altKey };
      if (nodeEl && !nodeEl.classList.contains("rm-dim")) {
        const n = this.nodes.get(nodeEl.dataset.id);
        // Kumu: Alt + drag draws a connection; in sketch mode a plain drag does (and Alt + drag moves).
        const connecting = this.opts.editable && (this.connectMode ? !ev.altKey : ev.altKey);
        const group = !connecting && this.selected.has(n.id) && this.selected.size > 1
          ? [...this.selected].map(id => this.nodes.get(id)).filter(Boolean) : [n];
        drag = Object.assign(base, { kind: connecting ? "connect" : "node", n, group, last: p });
      } else if (linkEl && !linkEl.classList.contains("rm-dim")) {
        drag = Object.assign(base, { kind: "link", id: linkEl.dataset.id });
      } else {
        drag = Object.assign(base, { kind: "pan", tx: this.tx, ty: this.ty, wx: p.x, wy: p.y });
      }
      // Kumu: click and hold – on the map clears the focus, on an element extends it (Shift: moves it there).
      const d = drag;
      d.timer = setTimeout(() => {
        if (drag !== d || d.moved) return;
        d.held = true;
        if (d.kind === "node" || d.kind === "connect") this.opts.onHold?.({ kind: "element", id: d.n.id }, { shift: d.shift });
        else if (d.kind === "link") this.opts.onHold?.({ kind: "connection", id: d.id }, { shift: d.shift });
        else this.opts.onHold?.(null, { shift: d.shift });
      }, HOLD_MS);
      el.setPointerCapture(ev.pointerId);
    });

    el.addEventListener("pointermove", ev => {
      if (!drag) {
        const nodeEl = ev.target.closest(".rm-node");
        const id = nodeEl && !nodeEl.classList.contains("rm-dim") ? nodeEl.dataset.id : null;
        if (id !== this.hover) {
          this.hover = id;
          this.#applyClasses();
        }
        return;
      }
      const dist = Math.hypot(ev.clientX - drag.sx, ev.clientY - drag.sy);
      if (!drag.moved && dist < 4) return;
      if (drag.held) return;
      drag.moved = true;
      clearTimeout(drag.timer);
      const p = this.toWorld(ev.clientX, ev.clientY);
      if (drag.kind === "pan") {
        this.tx = drag.tx + ev.clientX - drag.sx;
        this.ty = drag.ty + ev.clientY - drag.sy;
        this.#applyTransform();
        el.classList.add("rm-panning");
        this.userMoved = true;
      } else if (drag.kind === "node") {
        const dx = p.x - drag.last.x, dy = p.y - drag.last.y;
        drag.last = p;
        for (const n of drag.group) {
          n.dragging = true;
          n.x += dx;
          n.y += dy;
        }
        this.#draw();
        if (!this.paused && this.alpha < 0.05 && this.links.length) this.relayout(0.08);
      } else if (drag.kind === "connect") {
        const n = drag.n;
        this.ghost.setAttribute("d", `M${n.x},${n.y}L${p.x},${p.y}`);
        const over = document.elementFromPoint(ev.clientX, ev.clientY)?.closest?.(".rm-node");
        this.nodeLayer.querySelectorAll(".rm-target").forEach(x => x.classList.remove("rm-target"));
        if (over && over.dataset.id !== n.id) over.classList.add("rm-target");
      }
    });

    const end = ev => {
      if (!drag) return;
      const d = drag;
      drag = null;
      clearTimeout(d.timer);
      el.classList.remove("rm-panning");
      if (d.kind === "connect") {
        this.ghost.setAttribute("d", "");
        this.nodeLayer.querySelectorAll(".rm-target").forEach(x => x.classList.remove("rm-target"));
      }
      if (d.held || ev.type === "pointercancel") {
        for (const n of d.group ?? []) n.dragging = false;
        return;
      }
      if (d.kind === "node") {
        if (d.moved) {
          for (const n of d.group) {
            n.dragging = false;
            if (this.opts.editable) n.fixed = true;
          }
          this.#applyClasses();
          this.#commitPositions(d.group.map(n => n.id));
        } else this.#click({ kind: "element", id: d.n.id }, d);
      } else if (d.kind === "connect") {
        const over = document.elementFromPoint(ev.clientX, ev.clientY)?.closest?.(".rm-node");
        if (d.moved && over && over.dataset.id !== d.n.id) this.opts.onConnect?.(d.n.id, over.dataset.id);
        else if (d.moved && !over && this.opts.editable) {
          // Dropped on empty space: a new element there, connected to this one.
          const p = this.toWorld(ev.clientX, ev.clientY);
          this.opts.onConnectToNew?.(d.n.id, Math.round(p.x), Math.round(p.y));
        } else if (!d.moved) this.#click({ kind: "element", id: d.n.id }, d);
      } else if (d.kind === "link") {
        if (!d.moved) this.#click({ kind: "connection", id: d.id }, d);
      } else if (d.kind === "pan" && !d.moved) {
        // Kumu: Alt + click (or a click in sketch mode) adds an element there.
        if (this.opts.editable && (d.alt || this.connectMode)) this.opts.onCreate?.(Math.round(d.wx), Math.round(d.wy));
        else this.#click(null, d);
      }
    };
    el.addEventListener("pointerup", end);
    el.addEventListener("pointercancel", end);
    el.addEventListener("pointerleave", () => {
      if (this.hover && !drag) {
        this.hover = null;
        this.#applyClasses();
      }
    });

    // Kumu: double-click = quick zoom.
    el.addEventListener("dblclick", ev => {
      const rect = el.getBoundingClientRect();
      const nodeEl = ev.target.closest(".rm-node");
      this.userMoved = true;
      if (nodeEl) {
        const n = this.nodes.get(nodeEl.dataset.id);
        const k = Math.min(4, Math.max(this.k * 1.8, 1.2));
        this.#animateTo(k, rect.width / 2 - n.x * k, rect.height / 2 - n.y * k, true);
      } else {
        const px = ev.clientX - rect.left, py = ev.clientY - rect.top;
        const k = Math.min(4, this.k * 2);
        const f = k / this.k;
        this.#animateTo(k, px - (px - this.tx) * f, py - (py - this.ty) * f, true);
      }
    });
  }

  #click(sel, d) {
    this.opts.onSelect?.(sel, { toggle: !!d?.shift });
  }

  /** Where the middle of the screen is, in map coordinates (for new elements). */
  viewCenter() {
    const rect = this.svg.getBoundingClientRect();
    return { x: Math.round((rect.width / 2 - this.tx) / this.k), y: Math.round((rect.height / 2 - this.ty) / this.k) };
  }

  /** Render the current map to a stand-alone SVG string (for export). */
  exportSVG() {
    const clone = this.svg.cloneNode(true);
    const visible = [...this.nodes.values()];
    let x0 = -100, y0 = -100, x1 = 100, y1 = 100;
    if (visible.length) {
      x0 = Math.min(...visible.map(n => n.x - n.r)) - 60;
      y0 = Math.min(...visible.map(n => n.y - n.r)) - 60;
      x1 = Math.max(...visible.map(n => n.x + n.r)) + 60;
      y1 = Math.max(...visible.map(n => n.y + n.r)) + 90;
    }
    clone.setAttribute("xmlns", SVGNS);
    clone.setAttribute("viewBox", `${x0} ${y0} ${x1 - x0} ${y1 - y0}`);
    clone.querySelector(".rm-root").removeAttribute("transform");
    const style = document.createElementNS(SVGNS, "style");
    const cs = getComputedStyle(this.container);
    style.textContent = `.rm-node-label{font:600 12px sans-serif;fill:${cs.getPropertyValue("--rm-label") || "#333"};text-anchor:middle;paint-order:stroke;stroke:${cs.getPropertyValue("--rm-bg") || "#fff"};stroke-width:3px}
      .rm-link-line{fill:none;stroke-width:1.6}.rm-link-line.dashed{stroke-dasharray:8 5}.rm-link-line.dotted{stroke-dasharray:2 4;stroke-linecap:round}
      .rm-link-hit,.rm-node-halo,.rm-ghost{display:none}.rm-node-shape{stroke:#fff;stroke-width:2}.rm-node-ring{fill:none;stroke-width:3}
      .rm-link-label{font:11px sans-serif;text-anchor:middle;fill:#555}.rm-hidden{display:none}`;
    clone.prepend(style);
    return `<?xml version="1.0" encoding="UTF-8"?>\n${clone.outerHTML}`;
  }
}

export { esc };
