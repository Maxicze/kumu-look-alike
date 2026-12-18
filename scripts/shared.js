/* ============================================================
 *  Maxicze's KumuLookAlike – data model shared by Foundry and the web page
 * ============================================================ */

export const MOD = "kumu-look-alike";
export const KEY = `${MOD}.maps`;
export const PAGE = "index.html";
export const CHANNEL = `${MOD}.channel`;
/** Roles that may edit maps (Assistant GM and Gamemaster: they may write world settings). */
export const EDIT_ROLE = 3;
export const GM_ROLE = 4;

export const SHAPES = ["circle", "square", "diamond", "triangle", "hexagon"];
export const LINE_STYLES = ["solid", "dashed", "dotted"];
export const DIRECTIONS = ["directed", "mutual", "undirected"];
export const PALETTE = ["#4e79a7", "#f28e2b", "#e15759", "#76b7b2", "#59a14f", "#edc948", "#b07aa1", "#ff9da7", "#9c755f", "#bab0ac", "#8b0000", "#2f4b7c"];

export function randomId(n = 12) {
  const chars = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
  const bytes = crypto.getRandomValues(new Uint8Array(n));
  return Array.from(bytes, b => chars[b % chars.length]).join("");
}

export function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

export function clone(v) {
  return v === undefined ? v : JSON.parse(JSON.stringify(v));
}

/** Visibility of a map, element or connection.
 *  mode "all": everybody who can see the parent; "gm": only editors; "users": the listed users (and editors). */
export function defaultVisibility() {
  return { mode: "all", users: [] };
}

export function newMap(name, lang = "en") {
  const pl = lang === "pl";
  return normalizeMap({
    id: randomId(),
    name: name || (pl ? "Nowa mapa" : "New map"),
    description: "",
    theme: "light",
    access: { mode: "gm", users: [] },
    elementTypes: [
      { id: randomId(8), name: pl ? "Postać" : "Person", color: "#4e79a7", shape: "circle" },
      { id: randomId(8), name: pl ? "Frakcja" : "Faction", color: "#e15759", shape: "hexagon" },
      { id: randomId(8), name: pl ? "Miejsce" : "Place", color: "#59a14f", shape: "square" }
    ],
    connectionTypes: [
      { id: randomId(8), name: pl ? "Sojusz" : "Ally", color: "#59a14f", style: "solid", direction: "mutual" },
      { id: randomId(8), name: pl ? "Wrogość" : "Enemy", color: "#e15759", style: "solid", direction: "mutual" },
      { id: randomId(8), name: pl ? "Podlega" : "Serves", color: "#4e79a7", style: "solid", direction: "directed" },
      { id: randomId(8), name: pl ? "Plotka" : "Rumour", color: "#9c755f", style: "dashed", direction: "directed" }
    ],
    elements: [],
    connections: [],
    created: Date.now(),
    updated: Date.now()
  });
}

function normVis(v) {
  const mode = ["all", "gm", "users"].includes(v?.mode) ? v.mode : "all";
  return { mode, users: Array.isArray(v?.users) ? v.users.filter(Boolean) : [] };
}

/** Fill in missing fields so older or imported data is always safe to use. */
export function normalizeMap(m) {
  m ??= {};
  const map = {
    id: m.id || randomId(),
    name: String(m.name ?? ""),
    description: String(m.description ?? ""),
    theme: m.theme === "dark" ? "dark" : "light",
    access: normVis(m.access ?? { mode: "gm" }),
    sizeByDegree: !!m.sizeByDegree,
    curved: m.curved !== false,
    elementTypes: (m.elementTypes ?? []).map(t => ({
      id: t.id || randomId(8),
      name: String(t.name ?? ""),
      color: t.color || "#888888",
      shape: SHAPES.includes(t.shape) ? t.shape : "circle"
    })),
    connectionTypes: (m.connectionTypes ?? []).map(t => ({
      id: t.id || randomId(8),
      name: String(t.name ?? ""),
      color: t.color || "#999999",
      style: LINE_STYLES.includes(t.style) ? t.style : "solid",
      direction: DIRECTIONS.includes(t.direction) ? t.direction : "directed"
    })),
    elements: [],
    connections: [],
    created: m.created ?? Date.now(),
    updated: m.updated ?? Date.now()
  };
  const ids = new Set();
  for (const e of m.elements ?? []) {
    const id = e.id && !ids.has(e.id) ? e.id : randomId();
    ids.add(id);
    map.elements.push({
      id,
      label: String(e.label ?? ""),
      type: e.type ?? null,
      description: String(e.description ?? ""),
      gmNotes: String(e.gmNotes ?? ""),
      tags: Array.isArray(e.tags) ? e.tags.map(String).filter(Boolean) : [],
      fields: Array.isArray(e.fields) ? e.fields.filter(f => f && (f.key || f.value)).map(f => ({ key: String(f.key ?? ""), value: String(f.value ?? "") })) : [],
      image: String(e.image ?? ""),
      color: e.color || "",
      size: Number(e.size) > 0 ? Number(e.size) : 1,
      url: String(e.url ?? ""),
      uuid: String(e.uuid ?? ""),
      x: Number.isFinite(e.x) ? e.x : null,
      y: Number.isFinite(e.y) ? e.y : null,
      fixed: !!e.fixed,
      visibility: normVis(e.visibility)
    });
  }
  for (const c of m.connections ?? []) {
    if (!ids.has(c.from) || !ids.has(c.to)) continue;
    map.connections.push({
      id: c.id || randomId(),
      from: c.from,
      to: c.to,
      type: c.type ?? null,
      label: String(c.label ?? ""),
      description: String(c.description ?? ""),
      direction: DIRECTIONS.includes(c.direction) ? c.direction : "",
      visibility: normVis(c.visibility)
    });
  }
  return map;
}

/* ---------- visibility ---------- */

export function canEdit(user) {
  return (user?.role ?? 0) >= EDIT_ROLE;
}

function passes(vis, userId) {
  if (!vis || vis.mode === "all") return true;
  if (vis.mode === "users") return vis.users.includes(userId);
  return false;
}

/** Can this user see the map at all? Editors see everything. */
export function canSeeMap(map, user) {
  if (!map || !user) return false;
  if (canEdit(user)) return true;
  return passes(map.access, user._id ?? user.id);
}

/**
 * The part of a map one user may see: hidden elements and connections are removed,
 * and so are connections whose ends are hidden and the GM notes.
 * Editors get the whole map unless `asUser` asks for someone else's view (preview).
 */
export function visibleMap(map, user) {
  if (!map) return null;
  if (canEdit(user)) return map;
  const uid = user?._id ?? user?.id;
  if (!canSeeMap(map, user)) return null;
  const elements = map.elements.filter(e => passes(e.visibility, uid)).map(e => Object.assign({}, e, { gmNotes: "" }));
  const ids = new Set(elements.map(e => e.id));
  const connections = map.connections.filter(c => ids.has(c.from) && ids.has(c.to) && passes(c.visibility, uid));
  return Object.assign({}, map, { elements, connections });
}

export function listVisibleMaps(all, user) {
  return Object.values(all ?? {})
    .map(m => normalizeMap(m))
    .filter(m => canSeeMap(m, user))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/* ---------- import ---------- */

/**
 * Read a Kumu JSON export ({elements:[{attributes:{label,...}}], connections:[{from,to,attributes}]})
 * or this module's own export. Returns a normalized map.
 */
export function importMapData(json, lang = "en") {
  if (json?.elements && json.elements.some(e => e.attributes)) return fromKumu(json, lang);
  const src = json?.map ?? json;
  if (!src || !Array.isArray(src.elements)) throw new Error("format");
  const map = normalizeMap(clone(src));
  map.id = randomId();
  return map;
}

function fromKumu(json, lang) {
  const map = newMap(json.name || "Kumu", lang);
  map.elementTypes = [];
  map.connectionTypes = [];
  const typeFor = (list, name, extra) => {
    if (!name) return null;
    let t = list.find(x => x.name.toLowerCase() === String(name).toLowerCase());
    if (!t) {
      t = Object.assign({ id: randomId(8), name: String(name), color: PALETTE[list.length % PALETTE.length] }, extra);
      list.push(t);
    }
    return t.id;
  };
  const byKey = new Map();
  for (const raw of json.elements ?? []) {
    const a = raw.attributes ?? {};
    const tags = Array.isArray(a.tags) ? a.tags : String(a.tags ?? "").split(/[|,]/).map(s => s.trim()).filter(Boolean);
    const known = new Set(["label", "element type", "type", "description", "tags", "image", "color"]);
    const fields = Object.entries(a).filter(([k, v]) => !known.has(k) && v != null && typeof v !== "object").map(([key, value]) => ({ key, value: String(value) }));
    const el = {
      id: randomId(),
      label: a.label ?? "",
      type: typeFor(map.elementTypes, a["element type"] ?? a.type, { shape: "circle" }),
      description: a.description ?? "",
      tags,
      fields,
      image: a.image ?? "",
      color: a.color ?? ""
    };
    map.elements.push(el);
    for (const k of [raw._id, raw.id, a.label].filter(Boolean)) byKey.set(String(k), el.id);
  }
  for (const raw of json.connections ?? []) {
    const a = raw.attributes ?? {};
    const from = byKey.get(String(raw.from));
    const to = byKey.get(String(raw.to));
    if (!from || !to) continue;
    const dir = a["connection direction"] ?? raw.direction;
    map.connections.push({
      id: randomId(),
      from,
      to,
      type: typeFor(map.connectionTypes, a["connection type"] ?? a.type, { style: "solid", direction: "directed" }),
      label: a.label ?? "",
      description: a.description ?? "",
      direction: DIRECTIONS.includes(dir) ? dir : ""
    });
  }
  return normalizeMap(map);
}

/* ---------- small markdown for descriptions ---------- */

/** Paragraphs, line breaks, **bold**, *italic*, [text](url) and bare links. Input is escaped first. */
export function miniMarkdown(text) {
  const out = esc(text)
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>')
    .replace(/(^|[\s(])(https?:\/\/[^\s<)]+)/g, '$1<a href="$2" target="_blank" rel="noopener">$2</a>')
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<em>$2</em>");
  return out.split(/\n{2,}/).map(p => `<p>${p.replace(/\n/g, "<br>")}</p>`).join("");
}
