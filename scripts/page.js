/* ============================================================
 *  Maxicze's KumuLookAlike – the stand-alone page (index.html)
 *  Served by the Foundry server at /modules/kumu-look-alike/index.html.
 *  It uses the Foundry login (the same session cookie as the game tab, or its
 *  own login form) and reads/writes the world setting through Foundry's socket,
 *  so every change shows up live for everybody.
 *  Link format: index.html#<mapId> or index.html#<mapId>/<elementId>
 * ============================================================ */

import {
  MOD, KEY, CHANNEL, EDIT_ROLE, SHAPES, LINE_STYLES, DIRECTIONS, PALETTE,
  randomId, esc, clone, newMap, normalizeMap, canEdit, visibleMap, listVisibleMaps,
  importMapData, miniMarkdown
} from "./shared.js";
import { GraphView, shapePath } from "./graph.js";

const ROOT = location.pathname.split(`/modules/${MOD}/`)[0] + "/";
const BASE = location.pathname.replace(/[^/]*$/, "");
const EMBEDDED = window.self !== window.top;
const $ = (sel, root = document) => root.querySelector(sel);

let strings = {};
let lang = "en";
let socket = null;
let session = null;
let user = null;
let world = null;
let users = [];
let maps = {};
let recordId = null;

let currentId = null;
let draft = null;        // the open map (full data, normalized)
let graph = null;
let selection = null;    // the one selected item {kind:"element"|"connection", id}, or null
let selected = [];       // everything selected (Shift+click, A, Shift+E, Shift+C)
let editing = false;     // profile panel shows the edit form
let previewUser = "";    // editors: show the map as this user sees it
let saveTimer = null;
let saving = Promise.resolve();
let undoStack = [];
let lastSnap = 0;
let panelHidden = false;

/* ---------- small utilities ---------- */

function t(key, data) {
  let s = key.split(".").reduce((o, k) => o?.[k], strings.RELMAPS) ?? key;
  if (data) for (const [k, v] of Object.entries(data)) s = s.replaceAll(`{${k}}`, v);
  return s;
}

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const el = document.createElement("script");
    el.src = src;
    el.onload = resolve;
    el.onerror = () => reject(new Error(`Cannot load ${src}`));
    document.head.append(el);
  });
}

function cookie(name) {
  return document.cookie.split("; ").find(c => c.startsWith(`${name}=`))?.split("=")[1] ?? null;
}

function toast(type, msg) {
  const el = document.createElement("div");
  el.className = `rm-toast ${type}`;
  el.textContent = msg;
  $("#rm-toasts").append(el);
  setTimeout(() => el.classList.add("hide"), 3200);
  setTimeout(() => el.remove(), 3900);
}

function modal(title, html, buttons) {
  return new Promise(resolve => {
    const wrap = document.createElement("div");
    wrap.className = "rm-modal-wrap";
    wrap.innerHTML = `<form class="rm-modal">
      <h3>${esc(title)}</h3>
      <div class="rm-modal-body">${html}</div>
      <footer>${buttons.map((b, i) => `<button type="${i === 0 ? "submit" : "button"}" data-i="${i}" class="${b.cls ?? ""}">${esc(b.label)}</button>`).join("")}</footer>
    </form>`;
    const form = wrap.querySelector("form");
    const done = v => {
      wrap.remove();
      resolve(v);
    };
    form.addEventListener("submit", ev => {
      ev.preventDefault();
      done(buttons[0].value(form));
    });
    form.addEventListener("click", ev => {
      const b = ev.target.closest("button[data-i]");
      if (b && b.type === "button") done(buttons[Number(b.dataset.i)].value(form));
    });
    wrap.addEventListener("keydown", ev => ev.key === "Escape" && done(null));
    wrap.addEventListener("pointerdown", ev => ev.target === wrap && done(null));
    document.body.append(wrap);
    (form.querySelector("[autofocus]") ?? form.querySelector("input, select, button"))?.focus();
    form.querySelector("[autofocus]")?.select?.();
  });
}

const confirmBox = (title, text) => modal(title, `<p>${esc(text)}</p>`, [
  { label: t("Delete"), cls: "danger", value: () => true },
  { label: t("Cancel"), value: () => false }
]);

function imageUrl(path) {
  if (!path) return "";
  return /^(https?:|data:|blob:|\/)/.test(path) ? path : ROOT + path;
}

function mapLink(mapId, elementId) {
  return `${location.origin}${location.pathname}#${mapId}${elementId ? `/${elementId}` : ""}`;
}

async function copy(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast("info", t("Copied"));
  } catch {
    await modal(t("CopyLink"), `<input type="text" value="${esc(text)}" autofocus readonly>`, [{ label: "OK", value: () => true }]);
  }
}

function download(text, mime, name) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([text], { type: mime }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

const slug = s => String(s || "map").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "map";
const isEditor = () => canEdit(user);
const editable = () => isEditor() && !previewUser;

/* ---------- Foundry socket ---------- */

function connect() {
  return new Promise((resolve, reject) => {
    socket?.disconnect();
    socket = io.connect({
      path: `${ROOT}socket.io`,
      transports: ["websocket"],
      upgrade: false,
      reconnection: true,
      reconnectionDelay: 1000,
      query: { session: cookie("session") },
      cookie: false
    });
    const timer = setTimeout(() => reject(new Error("timeout")), 8000);
    socket.once("session", resp => {
      clearTimeout(timer);
      session = resp;
      resolve(resp);
    });
    socket.on("connect_error", () => setStatus(false));
    socket.on("disconnect", () => setStatus(false));
    socket.on("connect", () => setStatus(true));
    socket.on("modifyDocument", onModifyDocument);
  });
}

function emit(event, ...args) {
  return new Promise(resolve => socket.emit(event, ...args, resolve));
}

async function request(type, action, operation) {
  const resp = await emit("modifyDocument", { type, action, operation });
  if (resp?.error) throw new Error(resp.error.message ?? String(resp.error));
  return resp.result;
}

function setStatus(ok) {
  const el = $("#rm-status");
  if (!el) return;
  el.classList.toggle("off", !ok);
  el.title = ok ? t("Web.Connected") : t("Web.Disconnected");
}

/* ---------- storage ---------- */

async function loadMaps() {
  const result = await request("Setting", "get", { query: { key: KEY } });
  const rec = result?.[0];
  recordId = rec?._id ?? null;
  maps = rec ? JSON.parse(rec.value) ?? {} : {};
}

async function loadUsers() {
  try {
    users = ((await request("User", "get", { query: {} })) ?? [])
      .map(u => ({ _id: u._id, name: u.name, role: u.role, color: u.color }))
      .sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    users = [];
  }
}

const players = () => users.filter(u => u.role < EDIT_ROLE);

async function writeAll() {
  const value = JSON.stringify(maps);
  if (recordId) {
    await request("Setting", "update", { updates: [{ _id: recordId, value }], diff: true, modifiedTime: Date.now(), render: true });
  } else {
    const res = await request("Setting", "create", { data: [{ key: KEY, value }], modifiedTime: Date.now(), render: true });
    recordId = res?.[0]?._id ?? null;
  }
}

function scheduleSave(delay = 450) {
  clearTimeout(saveTimer);
  $("#rm-saving")?.classList.add("on");
  saveTimer = setTimeout(() => {
    saveTimer = null;
    saving = saving.then(writeAll).catch(err => {
      console.error(err);
      toast("error", t("Web.SaveFailed", { error: err.message }));
    }).finally(() => {
      if (!saveTimer) $("#rm-saving")?.classList.remove("on");
    });
  }, delay);
}

function onModifyDocument(resp) {
  const type = resp?.type ?? resp?.request?.type;
  const action = resp?.action ?? resp?.request?.action;
  if (type !== "Setting") return;
  let changed = false;
  for (const r of resp.result ?? []) {
    const id = typeof r === "string" ? r : r._id;
    if (r.key === KEY || (recordId && id === recordId)) {
      if (action === "delete") {
        maps = {};
        recordId = null;
      } else if (r.value !== undefined) {
        maps = JSON.parse(r.value) ?? {};
        recordId = r._id ?? recordId;
      }
      changed = true;
    }
  }
  if (!changed || saveTimer) return;
  renderList();
  if (!currentId) return;
  if (!maps[currentId]) {
    toast("warn", t("Web.MapGone"));
    return openMap(null);
  }
  draft = normalizeMap(clone(maps[currentId]));
  if (!isEditor() && !visibleMap(draft, user)) {
    toast("warn", t("Web.MapHidden"));
    return openMap(null);
  }
  refresh({ panel: !$(".rm-profile")?.contains(document.activeElement) });
}

/* ---------- editing ---------- */

/** Apply a change to the open map, redraw and save. */
function change(fn, { panel = true, snapshot = true } = {}) {
  if (!editable() || !draft) return;
  const now = Date.now();
  if (snapshot && now - lastSnap > 900) {
    undoStack.push(JSON.stringify(draft));
    if (undoStack.length > 60) undoStack.shift();
    lastSnap = now;
  }
  fn(draft);
  draft.updated = now;
  maps[currentId] = clone(draft);
  refresh({ panel });
  renderList();
  scheduleSave();
}

function undo() {
  if (!editable() || !undoStack.length) return;
  draft = normalizeMap(JSON.parse(undoStack.pop()));
  maps[currentId] = clone(draft);
  lastSnap = 0;
  refresh();
  scheduleSave(100);
  toast("info", t("Undone"));
}

const el = id => draft?.elements.find(e => e.id === id);
const conn = id => draft?.connections.find(c => c.id === id);
const etype = id => draft?.elementTypes.find(x => x.id === id);
const ctype = id => draft?.connectionTypes.find(x => x.id === id);

function addElement(data = {}, { quiet = false } = {}) {
  const c = graph?.viewCenter() ?? { x: 0, y: 0 };
  const e = Object.assign({
    id: randomId(),
    label: t("NewElement"),
    type: draft.elementTypes[0]?.id ?? null,
    x: c.x + Math.round((Math.random() - 0.5) * 40),
    y: c.y + Math.round((Math.random() - 0.5) * 40),
    fixed: true
  }, data);
  change(m => m.elements.push(normalizeMap({ elements: [e] }).elements[0]), { panel: false });
  // A new element must not disappear behind the current focus.
  if (graph?.focus) graph.extendFocus(e.id);
  if (!quiet) {
    select({ kind: "element", id: e.id }, { edit: true });
    focusLabel();
  }
  return e.id;
}

function focusLabel() {
  setTimeout(() => {
    const input = $('.rm-profile [name="label"]');
    input?.focus();
    input?.select();
  }, 30);
}

function addConnection(from, to, { keepSelection = false, type } = {}) {
  if (from === to) return;
  const id = randomId();
  change(m => m.connections.push({
    id, from, to, type: type ?? m.connectionTypes[0]?.id ?? null, label: "", description: "", direction: "", visibility: { mode: "all", users: [] }
  }), { panel: false });
  if (!keepSelection) select({ kind: "connection", id }, { edit: true });
  return id;
}

async function deleteSelection() {
  if (!editable() || !selected.length) return;
  const els = new Set(selected.filter(x => x.kind === "element").map(x => x.id));
  const cons = new Set(selected.filter(x => x.kind === "connection").map(x => x.id));
  if (els.size) {
    const n = draft.connections.filter(c => els.has(c.from) || els.has(c.to)).length;
    const text = els.size === 1
      ? t("DeleteElementConfirm", { name: el([...els][0])?.label || "…", n })
      : t("DeleteManyConfirm", { e: els.size, n: n + [...cons].filter(id => { const c = conn(id); return c && !els.has(c.from) && !els.has(c.to); }).length });
    if (!(await confirmBox(t("DeleteElement"), text))) return;
  }
  change(m => {
    m.elements = m.elements.filter(x => !els.has(x.id));
    m.connections = m.connections.filter(c => !cons.has(c.id) && !els.has(c.from) && !els.has(c.to));
  });
  select(null);
}

/* ---------- bulk changes on the selection (Kumu: P, Alt+P, U, D, M, Alt+D) ---------- */

const selIds = kind => selected.filter(x => x.kind === kind).map(x => x.id);

function setPinned(pinned) {
  const ids = new Set(selIds("element"));
  if (!editable() || !ids.size) return;
  for (const id of ids) {
    const n = graph.nodes.get(id);
    if (n) n.fixed = pinned;
  }
  change(m => m.elements.forEach(e => ids.has(e.id) && (e.fixed = pinned)));
  if (!pinned) graph.relayout(0.3);
  toast("info", t(pinned ? "Pinned" : "Unpinned", { n: ids.size }));
}

function setDirection(dir) {
  const ids = new Set(selIds("connection"));
  if (!editable() || !ids.size) return;
  change(m => m.connections.forEach(c => ids.has(c.id) && (c.direction = dir)));
  toast("info", t("DirectionSet", { dir: t(`Dir.${dir}`), n: ids.size }));
}

function reverseSelected() {
  const ids = new Set(selIds("connection"));
  if (!editable() || !ids.size) return;
  change(m => m.connections.forEach(c => {
    if (ids.has(c.id)) [c.from, c.to] = [c.to, c.from];
  }));
}

function selectAll(kind) {
  if (!graph?.map) return;
  const visible = graph.visibleIds();
  const list = [];
  if (kind !== "connection") for (const e of graph.map.elements) if (visible.has(e.id)) list.push({ kind: "element", id: e.id });
  if (kind !== "element") for (const c of graph.map.connections) if (visible.has(c.from) && visible.has(c.to)) list.push({ kind: "connection", id: c.id });
  select(null, { list });
}

/** Kumu X: the selection (or everything) as CSV files that Excel opens. */
function exportCSV() {
  if (!graph?.map) return;
  const m = graph.map;
  const pick = new Set(selected.map(x => x.id));
  const all = !pick.size;
  const cell = v => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const csv = rows => "sep=;\r\n" + rows.map(r => r.map(cell).join(";")).join("\r\n");
  const label = id => m.elements.find(e => e.id === id)?.label ?? "";
  const els = m.elements.filter(e => all || pick.has(e.id));
  const cons = m.connections.filter(c => all || pick.has(c.id));
  const keys = [...new Set(els.flatMap(e => e.fields.map(f => f.key)))];
  if (els.length) download("\ufeff" + csv([
    ["Label", "Type", "Description", "Tags", "Image", ...keys],
    ...els.map(e => [e.label, etype(e.type)?.name, e.description, e.tags.join(" | "), e.image, ...keys.map(k => e.fields.find(f => f.key === k)?.value ?? "")])
  ]), "text/csv", `${slug(draft.name)}-elements.csv`);
  if (cons.length) download("\ufeff" + csv([
    ["From", "To", "Type", "Direction", "Label", "Description"],
    ...cons.map(c => [label(c.from), label(c.to), ctype(c.type)?.name, c.direction || ctype(c.type)?.direction || "directed", c.label, c.description])
  ]), "text/csv", `${slug(draft.name)}-connections.csv`);
}

/* ---------- login ---------- */

async function showLogin(message) {
  const data = await emit("getJoinData");
  world = data?.world ?? world;
  const active = new Set(data?.activeUsers ?? []);
  const list = (data?.users ?? []).map(u => Object.assign({}, u, { active: active.has(u._id) }));
  $("#rm-app").innerHTML = `
    <div class="rm-login">
      <form>
        <h1><i class="fa-solid fa-diagram-project"></i> ${esc(t("Title"))}</h1>
        <p class="rm-world">${esc(world?.title ?? "")}</p>
        ${message ? `<p class="rm-error">${esc(message)}</p>` : ""}
        <label>${esc(t("Web.User"))}
          <select name="userid" required>
            <option value=""></option>
            ${list.map(u => `<option value="${u._id}">${esc(u.name)}${u.active ? ` (${esc(t("Web.InGame"))})` : ""}</option>`).join("")}
          </select></label>
        <label>${esc(t("Web.Password"))}<input type="password" name="password" autocomplete="current-password"></label>
        <button type="submit"><i class="fa-solid fa-right-to-bracket"></i> ${esc(t("Web.Login"))}</button>
        <p class="hint">${esc(t("Web.LoginHint"))}</p>
      </form>
    </div>`;
  $(".rm-login form").addEventListener("submit", async ev => {
    ev.preventDefault();
    const form = ev.currentTarget;
    const body = { action: "join", userid: form.elements.userid.value, password: form.elements.password.value };
    if (!body.userid) return;
    try {
      const res = await fetch(`${ROOT}join`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const text = await res.text();
      let json = {};
      try {
        json = JSON.parse(text);
      } catch {
        json = { message: text };
      }
      if (!res.ok || json.status === "failed" || json.error) {
        const code = String(json.message ?? json.error ?? res.statusText);
        const known = { "JOIN.ErrorInvalidPassword": "Web.BadPassword", "JOIN.ErrorUserDoesNotExist": "Web.NoSuchUser", "JOIN.ErrorBanned": "Web.Banned" };
        throw new Error(known[code] ? t(known[code]) : code);
      }
      await start();
    } catch (err) {
      showLogin(t("Web.LoginFailed", { error: err.message }));
    }
  });
}

/* ---------- page shell ---------- */

function renderShell() {
  $("#rm-app").innerHTML = `
    <header class="rm-top">
      <button type="button" class="rm-icon-btn" data-act="maps" title="${esc(t("Maps"))}"><i class="fa-solid fa-bars"></i></button>
      <span class="rm-brand"><i class="fa-solid fa-diagram-project"></i> <span class="rm-map-name">${esc(t("Title"))}</span></span>
      <div class="rm-search">
        <i class="fa-solid fa-magnifying-glass"></i>
        <input type="search" placeholder="${esc(t("Search"))}" autocomplete="off">
        <ol class="rm-search-results"></ol>
      </div>
      <span class="rm-spacer"></span>
      <span id="rm-saving" title="${esc(t("Web.Saving"))}"><i class="fa-solid fa-floppy-disk"></i></span>
      ${isEditor() ? `<label class="rm-preview" title="${esc(t("PreviewHint"))}"><i class="fa-solid fa-eye"></i>
        <select name="preview"><option value="">${esc(t("PreviewAll"))}</option>
        ${players().map(u => `<option value="${u._id}">${esc(t("PreviewAs", { name: u.name }))}</option>`).join("")}</select></label>` : ""}
      <span class="rm-user"><i class="fa-solid fa-user"></i> ${esc(user?.name ?? "")}</span>
      <span id="rm-status" title="${esc(t("Web.Connected"))}"><i class="fa-solid fa-circle"></i></span>
      ${EMBEDDED ? `<button type="button" class="rm-icon-btn" data-act="newtab" title="${esc(t("OpenInTab"))}"><i class="fa-solid fa-up-right-from-square"></i></button>`
        : `<a class="rm-icon-btn" href="${ROOT}game" target="_blank" title="${esc(t("Web.OpenFoundry"))}"><i class="fa-solid fa-dice-d20"></i></a>`}
    </header>
    <div class="rm-body">
      <aside class="rm-drawer"></aside>
      <aside class="rm-profile"></aside>
      <main class="rm-stage">
        <div class="rm-placeholder">${esc(t("Web.ChooseMap"))}</div>
      </main>
    </div>`;
  const top = $(".rm-top");
  top.addEventListener("click", ev => {
    const act = ev.target.closest("[data-act]")?.dataset.act;
    if (act === "maps") document.body.classList.toggle("rm-drawer-open");
    if (act === "newtab") window.open(location.href, "_blank");
  });
  top.querySelector('[name="preview"]')?.addEventListener("change", ev => {
    previewUser = ev.currentTarget.value;
    document.body.classList.toggle("rm-previewing", !!previewUser);
    editing = false;
    refresh();
  });
  bindSearch();
  $(".rm-drawer").addEventListener("click", onDrawerClick);
  $(".rm-profile").addEventListener("click", onPanelClick);
  $(".rm-profile").addEventListener("input", onPanelInput);
  $(".rm-profile").addEventListener("change", onPanelChange);
  renderList();
}

/* ---------- map list ---------- */

function renderList() {
  const box = $(".rm-drawer");
  if (!box) return;
  const list = listVisibleMaps(maps, user);
  const accessIcon = m => (m.access.mode === "all" ? "fa-users" : m.access.mode === "users" ? "fa-user-group" : "fa-user-secret");
  const accessText = m => (m.access.mode === "all" ? t("AccessAll") : m.access.mode === "users" ? t("AccessSome", { n: m.access.users.length }) : t("AccessGM"));
  box.innerHTML = `
    <h2>${esc(t("Maps"))}</h2>
    ${isEditor() ? `<div class="rm-list-actions">
      <button type="button" data-act="new"><i class="fa-solid fa-plus"></i> ${esc(t("NewMap"))}</button>
      <button type="button" data-act="import"><i class="fa-solid fa-file-import"></i> ${esc(t("Import"))}</button>
    </div>` : ""}
    <ol>${list.map(m => `<li data-map="${m.id}" class="${m.id === currentId ? "active" : ""}">
      <a data-act="open"><i class="fa-solid fa-diagram-project"></i><span>${esc(m.name || "…")}</span></a>
      <small>${m.elements.length} <i class="fa-solid fa-circle-nodes"></i>
        ${isEditor() ? `<i class="fa-solid ${accessIcon(m)}" title="${esc(accessText(m))}"></i>` : ""}</small>
      ${isEditor() ? `<span class="rm-row-actions">
        <a data-act="link" title="${esc(t("CopyLink"))}"><i class="fa-solid fa-link"></i></a>
        <a data-act="duplicate" title="${esc(t("Duplicate"))}"><i class="fa-solid fa-copy"></i></a>
        <a data-act="delete" title="${esc(t("DeleteMap"))}"><i class="fa-solid fa-trash"></i></a></span>` : ""}
    </li>`).join("") || `<li class="muted">${esc(isEditor() ? t("NoMapsGM") : t("NoMaps"))}</li>`}</ol>`;
}

async function onDrawerClick(ev) {
  const a = ev.target.closest("[data-act]");
  if (!a) return;
  const id = a.closest("[data-map]")?.dataset.map;
  switch (a.dataset.act) {
    case "open":
      document.body.classList.remove("rm-drawer-open");
      return openMap(id);
    case "new": {
      const name = await modal(t("NewMap"), `<label>${esc(t("Name"))}<input type="text" name="name" autofocus></label>`, [
        { label: t("Create"), value: f => f.elements.name.value.trim() || null },
        { label: t("Cancel"), value: () => null }
      ]);
      if (!name) return;
      const m = newMap(name, lang);
      maps[m.id] = m;
      await writeAll();
      renderList();
      document.body.classList.remove("rm-drawer-open");
      return openMap(m.id);
    }
    case "import":
      return importFile();
    case "link":
      return copy(mapLink(id));
    case "duplicate": {
      const m = normalizeMap(clone(maps[id]));
      m.id = randomId();
      m.name = `${m.name} (${t("Copy")})`;
      maps[m.id] = m;
      await writeAll();
      renderList();
      return;
    }
    case "delete": {
      const m = maps[id];
      if (!(await confirmBox(t("DeleteMap"), t("DeleteMapConfirm", { name: m?.name ?? "" })))) return;
      delete maps[id];
      await writeAll();
      if (id === currentId) openMap(null);
      renderList();
    }
  }
}

async function importFile() {
  const file = await new Promise(resolve => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = ".json,application/json";
    input.addEventListener("change", () => resolve(input.files?.[0] ?? null));
    input.click();
  });
  if (!file) return;
  try {
    const m = importMapData(JSON.parse(await file.text()), lang);
    if (!m.name) m.name = file.name.replace(/\.json$/i, "");
    maps[m.id] = m;
    await writeAll();
    renderList();
    document.body.classList.remove("rm-drawer-open");
    openMap(m.id);
    toast("info", t("Imported", { n: m.elements.length }));
  } catch (err) {
    console.error(err);
    toast("error", t("ImportFailed"));
  }
}

/* ---------- open a map ---------- */

function openMap(id, elementId = null) {
  graph?.destroy();
  graph = null;
  selection = null;
  editing = false;
  undoStack = [];
  currentId = id && maps[id] ? id : null;
  draft = currentId ? normalizeMap(clone(maps[currentId])) : null;
  if (draft && !visibleMap(draft, user)) {
    toast("warn", t("Web.MapHidden"));
    currentId = null;
    draft = null;
  }
  const wantHash = currentId ? `${currentId}${elementId ? `/${elementId}` : ""}` : "";
  if (location.hash.slice(1) !== wantHash) history.replaceState(null, "", wantHash ? `#${wantHash}` : location.pathname);
  const stage = $(".rm-stage");
  if (!stage) return;
  renderList();
  if (!draft) {
    stage.innerHTML = `<div class="rm-placeholder">${esc(listVisibleMaps(maps, user).length ? t("Web.ChooseMap") : isEditor() ? t("NoMapsGM") : t("NoMaps"))}</div>`;
    $(".rm-map-name").textContent = t("Title");
    document.title = t("Title");
    $(".rm-profile").innerHTML = "";
    document.body.classList.add("rm-no-map");
    if (!listVisibleMaps(maps, user).length || !id) document.body.classList.add("rm-drawer-open");
    return;
  }
  document.body.classList.remove("rm-no-map");
  stage.innerHTML = `
    <div class="rm-graph"></div>
    <div class="rm-toolbar">
      <button type="button" data-act="add" class="rm-edit-only" title="${esc(t("AddElementHint"))}"><i class="fa-solid fa-plus"></i> ${esc(t("AddElement"))}</button>
      <button type="button" data-act="new-connection" class="rm-edit-only" title="${esc(t("NewConnectionHint"))}"><i class="fa-solid fa-share-nodes"></i> ${esc(t("Connect"))}</button>
      <button type="button" data-act="connect" class="rm-edit-only" title="${esc(t("SketchHint"))}"><i class="fa-solid fa-pencil"></i> ${esc(t("Sketch"))}</button>
      <button type="button" data-act="layout" class="rm-edit-only" title="${esc(t("LayoutHint"))}"><i class="fa-solid fa-wand-magic-sparkles"></i> ${esc(t("Layout"))}</button>
      <button type="button" data-act="settings" title="${esc(t("MapInfo"))}"><i class="fa-solid fa-sliders"></i></button>
      <button type="button" data-act="panel" title="${esc(t("TogglePanel"))} (Tab)"><i class="fa-solid fa-table-columns"></i></button>
      <button type="button" data-act="help" title="${esc(t("Shortcuts"))} (?)"><i class="fa-solid fa-keyboard"></i></button>
    </div>
    <div class="rm-focusbar"></div>
    <div class="rm-legend"></div>
    <div class="rm-zoom">
      <button type="button" data-act="zoom-in" title="${esc(t("ZoomIn"))}"><i class="fa-solid fa-plus"></i></button>
      <button type="button" data-act="zoom-out" title="${esc(t("ZoomOut"))}"><i class="fa-solid fa-minus"></i></button>
      <button type="button" data-act="fit" title="${esc(t("Fit"))}"><i class="fa-solid fa-expand"></i></button>
    </div>
    <div class="rm-hint rm-edit-only">${esc(t("EditHint"))}</div>`;
  graph = new GraphView($(".rm-graph"), {
    editable: editable(),
    imageUrl,
    onSelect: (sel, { toggle } = {}) => select(sel, { toggle }),
    onCreate: (x, y) => editable() && addElement({ x, y }),
    onConnect: (a, b) => addConnection(a, b),
    onConnectToNew: (from, x, y) => {
      const id = addElement({ x, y }, { quiet: true });
      addConnection(from, id, { keepSelection: true });
      select({ kind: "element", id }, { edit: true });
      focusLabel();
    },
    onHold: (target, { shift } = {}) => {
      // Kumu: click and hold – map: clear focus; element: extend focus; Shift: move the focus there.
      if (!target) return graph.setFocus(null);
      const ids = target.kind === "element" ? [target.id] : [conn(target.id)?.from, conn(target.id)?.to].filter(Boolean);
      if (shift || !graph.focus) graph.setFocus(ids, graph.focus?.degree ?? 1, { fit: false });
      else ids.forEach(id => graph.extendFocus(id));
    },
    onPositions: ch => change(m => {
      for (const [id, p] of Object.entries(ch)) {
        const e = m.elements.find(x => x.id === id);
        if (e) Object.assign(e, p);
      }
    }, { panel: false, snapshot: false }),
    onFocusChange: () => renderFocusBar()
  });
  stage.addEventListener("click", onStageClick);
  bindDrop(stage);
  refresh({ keepView: false });
  if (elementId && graph.nodes.has(elementId)) {
    setTimeout(() => select({ kind: "element", id: elementId }, { center: true }), 400);
  }
}

/** Redraw the graph, legend and profile panel from `draft`. */
function refresh({ panel = true, keepView = true } = {}) {
  if (!draft || !graph) return;
  const viewer = previewUser ? users.find(u => u._id === previewUser) ?? { _id: previewUser, role: 1 } : user;
  const shown = visibleMap(draft, viewer) ?? Object.assign({}, draft, { elements: [], connections: [] });
  graph.opts.editable = editable();
  document.body.classList.toggle("rm-can-edit", editable());
  $("#rm-app").dataset.theme = draft.theme;
  graph.setData(shown, { keepView });
  const known = new Set([...shown.elements.map(e => e.id), ...shown.connections.map(c => c.id)]);
  selected = selected.filter(x => known.has(x.id));
  selection = selected.length === 1 ? selected[0] : null;
  graph.select(selected);
  $(".rm-map-name").textContent = draft.name || "…";
  document.title = `${draft.name || "…"} – ${t("Title")}`;
  renderLegend(shown);
  renderFocusBar();
  if (panel) renderPanel();
}

/* ---------- selection & profile panel ---------- */

/**
 * Change the selection. `toggle` (Shift+click) adds or removes `sel`; `list` replaces everything.
 */
function select(sel, { edit = false, center = false, toggle = false, list = null } = {}) {
  if (list) selected = list;
  else if (toggle && sel) {
    const i = selected.findIndex(x => x.id === sel.id);
    if (i >= 0) selected.splice(i, 1);
    else selected.push(sel);
  } else if (toggle) return;
  else selected = sel ? [sel] : [];
  selection = selected.length === 1 ? selected[0] : null;
  sel = selection;
  editing = edit && editable() && !!sel;
  graph?.select(selected, { center });
  if (selected.length) {
    panelHidden = false;
    document.body.classList.remove("rm-panel-hidden");
  }
  const hash = currentId ? `${currentId}${sel?.kind === "element" ? `/${sel.id}` : ""}` : "";
  if (currentId && location.hash.slice(1) !== hash) history.replaceState(null, "", `#${hash}`);
  renderPanel();
}

function visibilityPicker(name, vis, { forMap = false } = {}) {
  const pl = players();
  const opts = forMap
    ? [["gm", t("AccessGM")], ["all", t("AccessAll")], ["users", t("AccessUsers")]]
    : [["all", t("VisInherit")], ["gm", t("VisGM")], ["users", t("VisUsers")]];
  return `<div class="rm-vis" data-vis="${name}">
    <select data-field="${name}.mode">${opts.map(([v, l]) => `<option value="${v}" ${vis.mode === v ? "selected" : ""}>${esc(l)}</option>`).join("")}</select>
    <div class="rm-vis-users ${vis.mode === "users" ? "" : "hidden"}">
      ${pl.map(u => `<label class="rm-check"><input type="checkbox" data-field="${name}.user" value="${u._id}" ${vis.users.includes(u._id) ? "checked" : ""}>
        <span class="rm-dot" style="background:${esc(u.color || "#888")}"></span>${esc(u.name)}</label>`).join("") || `<em>${esc(t("NoPlayers"))}</em>`}
    </div></div>`;
}

function visSummary(vis) {
  if (vis.mode === "all") return null;
  if (vis.mode === "gm") return `<span class="rm-badge secret"><i class="fa-solid fa-user-secret"></i> ${esc(t("VisGM"))}</span>`;
  const names = vis.users.map(id => users.find(u => u._id === id)?.name).filter(Boolean);
  return `<span class="rm-badge some"><i class="fa-solid fa-eye"></i> ${esc(names.join(", ") || t("Nobody"))}</span>`;
}

function renderPanel() {
  const box = $(".rm-profile");
  if (!box) return;
  if (!draft) {
    box.innerHTML = "";
    return;
  }
  const viewer = previewUser ? users.find(u => u._id === previewUser) ?? { _id: previewUser, role: 1 } : user;
  const shown = visibleMap(draft, viewer);
  let html = "";
  if (selected.length > 1) html = multiView(shown);
  else if (selection?.kind === "element") {
    const e = shown?.elements.find(x => x.id === selection.id);
    html = e ? (editing ? elementForm(e) : elementView(e, shown)) : "";
  } else if (selection?.kind === "connection") {
    const c = shown?.connections.find(x => x.id === selection.id);
    html = c ? (editing ? connectionForm(c) : connectionView(c, shown)) : "";
  }
  if (!html) html = editable() && editing ? mapForm() : mapView(shown);
  box.innerHTML = `<button type="button" class="rm-panel-close" data-act="close-panel" title="${esc(t("Close"))}"><i class="fa-solid fa-xmark"></i></button>${html}`;
}

/** Several items selected: a list plus changes for all of them at once. */
function multiView(shown) {
  const els = selected.filter(x => x.kind === "element").map(x => shown.elements.find(e => e.id === x.id)).filter(Boolean);
  const cons = selected.filter(x => x.kind === "connection").map(x => shown.connections.find(c => c.id === x.id)).filter(Boolean);
  const label = id => shown.elements.find(e => e.id === id)?.label || "…";
  const first = els[0] ?? cons[0];
  return `<div class="rm-profile-view">
    <div class="rm-profile-head"><h2>${esc(t("SelectedN", { n: selected.length }))}</h2>
      <span class="rm-chip">${els.length} ${esc(t("ElementsN"))} · ${cons.length} ${esc(t("ConnectionsN"))}</span></div>
    ${editable() ? `<div class="rm-bulk">
      ${els.length ? `<div class="rm-actions">
        <label>${esc(t("Type"))} <select data-bulk="etype"><option value="">—</option>${draft.elementTypes.map(x => `<option value="${x.id}">${esc(x.name)}</option>`).join("")}</select></label>
        <button type="button" data-act="bulk-pin"><i class="fa-solid fa-thumbtack"></i> ${esc(t("Pin"))} <kbd>P</kbd></button>
        <button type="button" data-act="bulk-unpin">${esc(t("Unpin"))} <kbd>Alt+P</kbd></button></div>` : ""}
      ${cons.length ? `<div class="rm-actions">
        <label>${esc(t("Type"))} <select data-bulk="ctype"><option value="">—</option>${draft.connectionTypes.map(x => `<option value="${x.id}">${esc(x.name)}</option>`).join("")}</select></label>
        <button type="button" data-act="bulk-dir" data-dir="undirected" title="${esc(t("Dir.undirected"))}">— <kbd>U</kbd></button>
        <button type="button" data-act="bulk-dir" data-dir="directed" title="${esc(t("Dir.directed"))}">→ <kbd>D</kbd></button>
        <button type="button" data-act="bulk-dir" data-dir="mutual" title="${esc(t("Dir.mutual"))}">↔ <kbd>M</kbd></button>
        <button type="button" data-act="bulk-reverse" title="${esc(t("Reverse"))}"><i class="fa-solid fa-right-left"></i> <kbd>Alt+D</kbd></button></div>` : ""}
      <div class="rm-label">${esc(t("WhoSeesAll"))}</div>
      <form class="rm-form" data-kind="bulk" onsubmit="return false">${visibilityPicker("visibility", first?.visibility ?? { mode: "all", users: [] })}</form>
      <div class="rm-actions"><button type="button" data-act="delete" class="danger"><i class="fa-solid fa-trash"></i> ${esc(t("DeleteSelected"))} <kbd>Del</kbd></button></div>
    </div>` : ""}
    <div class="rm-actions">
      <button type="button" data-act="focus-sel"><i class="fa-solid fa-crosshairs"></i> ${esc(t("Focus"))}</button>
      <button type="button" data-act="export-csv"><i class="fa-solid fa-file-excel"></i> ${esc(t("ExportCsv"))} <kbd>X</kbd></button>
    </div>
    ${els.length ? `<h3>${esc(t("ElementsN"))}</h3><ul class="rm-conn-list">${els.map(e => `<li><a data-act="goto" data-id="${e.id}">${esc(e.label || "…")}</a><span class="rm-conn-type">${esc(etype(e.type)?.name ?? "")}</span></li>`).join("")}</ul>` : ""}
    ${cons.length ? `<h3>${esc(t("ConnectionsN"))}</h3><ul class="rm-conn-list">${cons.map(c => `<li><a data-act="select-conn" data-id="${c.id}">${esc(label(c.from))} → ${esc(label(c.to))}</a><span class="rm-conn-type">${esc(ctype(c.type)?.name ?? "")}</span></li>`).join("")}</ul>` : ""}
  </div>`;
}

function typeChip(type) {
  if (!type) return "";
  return `<span class="rm-chip" style="--c:${esc(type.color)}"><svg viewBox="-12 -12 24 24"><path d="${shapePath(type.shape, 8)}" fill="${esc(type.color)}"/></svg>${esc(type.name)}</span>`;
}

function elementView(e, shown) {
  const type = etype(e.type);
  const links = shown.connections.filter(c => c.from === e.id || c.to === e.id);
  const other = c => shown.elements.find(x => x.id === (c.from === e.id ? c.to : c.from));
  const arrow = c => {
    const dir = c.direction || ctype(c.type)?.direction || "directed";
    if (dir === "mutual") return "fa-arrows-left-right";
    if (dir === "undirected") return "fa-minus";
    return c.from === e.id ? "fa-arrow-right" : "fa-arrow-left";
  };
  return `<div class="rm-profile-view">
    ${e.image ? `<div class="rm-profile-image"><img src="${esc(imageUrl(e.image))}" alt=""></div>` : ""}
    <div class="rm-profile-head">
      <h2>${esc(e.label || "…")}</h2>
      ${typeChip(type)}
      ${isEditor() ? visSummary(e.visibility) ?? "" : ""}
    </div>
    ${e.description ? `<div class="rm-desc">${miniMarkdown(e.description)}</div>` : ""}
    ${e.fields.length ? `<dl class="rm-fields">${e.fields.map(f => `<dt>${esc(f.key)}</dt><dd>${esc(f.value)}</dd>`).join("")}</dl>` : ""}
    ${e.tags.length ? `<div class="rm-tags">${e.tags.map(tag => `<a class="rm-tag" data-act="tag" data-tag="${esc(tag)}">${esc(tag)}</a>`).join("")}</div>` : ""}
    ${isEditor() && e.gmNotes ? `<div class="rm-gmnotes"><h4><i class="fa-solid fa-user-secret"></i> ${esc(t("GMNotes"))}</h4>${miniMarkdown(e.gmNotes)}</div>` : ""}
    <div class="rm-actions">
      <button type="button" data-act="focus"><i class="fa-solid fa-crosshairs"></i> ${esc(t("Focus"))}</button>
      ${e.uuid ? `<button type="button" data-act="open-doc"><i class="fa-solid fa-dice-d20"></i> ${esc(t("OpenInFoundry"))}</button>` : ""}
      ${e.url ? `<a class="button" href="${esc(e.url)}" target="_blank" rel="noopener"><i class="fa-solid fa-arrow-up-right-from-square"></i> ${esc(t("OpenUrl"))}</a>` : ""}
      <button type="button" data-act="copy-el-link" title="${esc(t("CopyLink"))}"><i class="fa-solid fa-link"></i></button>
    </div>
    ${editable() ? `<div class="rm-actions">
      <button type="button" data-act="edit" class="primary"><i class="fa-solid fa-pen"></i> ${esc(t("Edit"))}</button>
      <button type="button" data-act="pin"><i class="fa-solid fa-thumbtack"></i> ${esc(e.fixed ? t("Unpin") : t("Pin"))}</button>
      <button type="button" data-act="connect-to"><i class="fa-solid fa-share-nodes"></i> ${esc(t("ConnectTo"))}</button>
      <button type="button" data-act="delete" class="danger" title="${esc(t("Delete"))}"><i class="fa-solid fa-trash"></i></button>
    </div>` : ""}
    <h3>${esc(t("Connections"))} <small>${links.length}</small></h3>
    <ul class="rm-conn-list">${links.map(c => {
      const o = other(c);
      const ct = ctype(c.type);
      return `<li>
        <a data-act="goto" data-id="${o?.id ?? ""}"><i class="fa-solid ${arrow(c)}" style="color:${esc(ct?.color ?? "#999")}"></i> ${esc(o?.label || "…")}</a>
        <a class="rm-conn-type" data-act="select-conn" data-id="${c.id}">${esc([ct?.name, c.label].filter(Boolean).join(" · ") || "—")}</a>
      </li>`;
    }).join("") || `<li class="muted">${esc(t("NoConnections"))}</li>`}</ul>
  </div>`;
}

function elementForm(e) {
  const typeOpts = [`<option value="">—</option>`, ...draft.elementTypes.map(x => `<option value="${x.id}" ${x.id === e.type ? "selected" : ""}>${esc(x.name)}</option>`)].join("");
  return `<form class="rm-form" data-kind="element" data-id="${e.id}" onsubmit="return false">
    <div class="rm-form-head"><h2>${esc(t("EditElement"))}</h2>
      <button type="button" data-act="done" class="primary"><i class="fa-solid fa-check"></i> ${esc(t("Done"))}</button></div>
    <label>${esc(t("Label"))}<input type="text" name="label" data-field="label" value="${esc(e.label)}"></label>
    <div class="rm-row">
      <label>${esc(t("Type"))}<select data-field="type">${typeOpts}</select></label>
      <label class="rm-narrow">${esc(t("Size"))}<input type="number" data-field="size" min="0.4" max="4" step="0.1" value="${e.size}"></label>
    </div>
    <div class="rm-row">
      <label class="rm-color-field">${esc(t("Color"))}
        <span><input type="color" data-field="color" value="${esc(e.color || etype(e.type)?.color || "#8a8f98")}">
        <label class="rm-check"><input type="checkbox" data-field="useTypeColor" ${e.color ? "" : "checked"}> ${esc(t("TypeColor"))}</label></span></label>
    </div>
    <label>${esc(t("Image"))}<span class="rm-inline"><input type="text" data-field="image" value="${esc(e.image)}" placeholder="https://… / worlds/…">
      <button type="button" data-act="upload" title="${esc(t("Upload"))}"><i class="fa-solid fa-upload"></i></button></span></label>
    <label>${esc(t("Description"))}<textarea data-field="description" rows="6" placeholder="${esc(t("MarkdownHint"))}">${esc(e.description)}</textarea></label>
    <label>${esc(t("Tags"))}<input type="text" data-field="tags" value="${esc(e.tags.join(", "))}" placeholder="${esc(t("TagsHint"))}"></label>
    <div class="rm-fields-edit">
      <span class="rm-label">${esc(t("Fields"))}</span>
      ${e.fields.map((f, i) => `<div class="rm-inline" data-index="${i}">
        <input type="text" data-field="fieldKey" value="${esc(f.key)}" placeholder="${esc(t("FieldName"))}">
        <input type="text" data-field="fieldValue" value="${esc(f.value)}" placeholder="${esc(t("FieldValue"))}">
        <button type="button" data-act="field-del" title="${esc(t("Delete"))}"><i class="fa-solid fa-xmark"></i></button></div>`).join("")}
      <button type="button" data-act="field-add"><i class="fa-solid fa-plus"></i> ${esc(t("AddField"))}</button>
    </div>
    <label>${esc(t("Url"))}<input type="text" data-field="url" value="${esc(e.url)}" placeholder="https://…"></label>
    <label>${esc(t("FoundryDoc"))}<input type="text" data-field="uuid" value="${esc(e.uuid)}" placeholder="Actor.… / JournalEntry.…">
      <small class="hint">${esc(t("FoundryDocHint"))}</small></label>
    <label>${esc(t("GMNotes"))}<textarea data-field="gmNotes" rows="3" placeholder="${esc(t("GMNotesHint"))}">${esc(e.gmNotes)}</textarea></label>
    <div class="rm-label">${esc(t("WhoSees"))}</div>
    ${visibilityPicker("visibility", e.visibility)}
    <div class="rm-actions">
      <button type="button" data-act="connect-to"><i class="fa-solid fa-share-nodes"></i> ${esc(t("ConnectTo"))}</button>
      <button type="button" data-act="delete" class="danger"><i class="fa-solid fa-trash"></i> ${esc(t("Delete"))}</button>
    </div>
  </form>`;
}

function connectionView(c, shown) {
  const a = shown.elements.find(x => x.id === c.from);
  const b = shown.elements.find(x => x.id === c.to);
  const ct = ctype(c.type);
  const dir = c.direction || ct?.direction || "directed";
  const icon = dir === "mutual" ? "fa-arrows-left-right" : dir === "undirected" ? "fa-minus" : "fa-arrow-right";
  return `<div class="rm-profile-view">
    <div class="rm-profile-head">
      <h2 class="rm-conn-title"><a data-act="goto" data-id="${a?.id}">${esc(a?.label || "…")}</a>
        <i class="fa-solid ${icon}" style="color:${esc(ct?.color ?? "#999")}"></i>
        <a data-act="goto" data-id="${b?.id}">${esc(b?.label || "…")}</a></h2>
      ${ct ? `<span class="rm-chip" style="--c:${esc(ct.color)}"><span class="rm-line ${ct.style}" style="border-color:${esc(ct.color)}"></span>${esc(ct.name)}</span>` : ""}
      ${isEditor() ? visSummary(c.visibility) ?? "" : ""}
    </div>
    ${c.label ? `<p class="rm-conn-label">${esc(c.label)}</p>` : ""}
    ${c.description ? `<div class="rm-desc">${miniMarkdown(c.description)}</div>` : ""}
    ${editable() ? `<div class="rm-actions">
      <button type="button" data-act="edit" class="primary"><i class="fa-solid fa-pen"></i> ${esc(t("Edit"))}</button>
      <button type="button" data-act="swap"><i class="fa-solid fa-right-left"></i> ${esc(t("Reverse"))}</button>
      <button type="button" data-act="delete" class="danger" title="${esc(t("Delete"))}"><i class="fa-solid fa-trash"></i></button>
    </div>` : ""}
  </div>`;
}

function connectionForm(c) {
  const a = el(c.from);
  const b = el(c.to);
  const typeOpts = [`<option value="">—</option>`, ...draft.connectionTypes.map(x => `<option value="${x.id}" ${x.id === c.type ? "selected" : ""}>${esc(x.name)}</option>`)].join("");
  const dirName = d => t(`Dir.${d}`);
  return `<form class="rm-form" data-kind="connection" data-id="${c.id}" onsubmit="return false">
    <div class="rm-form-head"><h2>${esc(t("EditConnection"))}</h2>
      <button type="button" data-act="done" class="primary"><i class="fa-solid fa-check"></i> ${esc(t("Done"))}</button></div>
    <p class="rm-conn-title"><a data-act="goto" data-id="${a?.id}">${esc(a?.label || "…")}</a> <i class="fa-solid fa-arrow-right"></i> <a data-act="goto" data-id="${b?.id}">${esc(b?.label || "…")}</a>
      <button type="button" data-act="swap" title="${esc(t("Reverse"))}"><i class="fa-solid fa-right-left"></i></button></p>
    <label>${esc(t("Type"))}<select data-field="type">${typeOpts}</select></label>
    <label>${esc(t("Direction"))}<select data-field="direction">
      <option value="">${esc(t("DirFromType"))}</option>
      ${DIRECTIONS.map(d => `<option value="${d}" ${c.direction === d ? "selected" : ""}>${esc(dirName(d))}</option>`).join("")}</select></label>
    <label>${esc(t("Label"))}<input type="text" name="label" data-field="label" value="${esc(c.label)}" placeholder="${esc(t("ConnLabelHint"))}"></label>
    <label>${esc(t("Description"))}<textarea data-field="description" rows="5">${esc(c.description)}</textarea></label>
    <div class="rm-label">${esc(t("WhoSees"))}</div>
    ${visibilityPicker("visibility", c.visibility)}
    <p class="hint">${esc(t("ConnVisHint"))}</p>
    <div class="rm-actions"><button type="button" data-act="delete" class="danger"><i class="fa-solid fa-trash"></i> ${esc(t("Delete"))}</button></div>
  </form>`;
}

function mapView(shown) {
  const m = shown ?? draft;
  return `<div class="rm-profile-view">
    <div class="rm-profile-head"><h2>${esc(draft.name || "…")}</h2>
      ${isEditor() ? `<span class="rm-badge">${esc(draft.access.mode === "all" ? t("AccessAll") : draft.access.mode === "users" ? t("AccessSome", { n: draft.access.users.length }) : t("AccessGM"))}</span>` : ""}</div>
    ${draft.description ? `<div class="rm-desc">${miniMarkdown(draft.description)}</div>` : ""}
    <p class="rm-stats"><i class="fa-solid fa-circle-nodes"></i> ${m.elements.length} ${esc(t("ElementsN"))} · <i class="fa-solid fa-share-nodes"></i> ${m.connections.length} ${esc(t("ConnectionsN"))}</p>
    <p class="hint">${esc(t("ViewHint"))}</p>
    <div class="rm-actions">
      <button type="button" data-act="copy-map-link"><i class="fa-solid fa-link"></i> ${esc(t("CopyLink"))}</button>
      ${editable() ? `<button type="button" data-act="edit-map" class="primary"><i class="fa-solid fa-sliders"></i> ${esc(t("MapSettings"))}</button>` : ""}
    </div>
  </div>`;
}

function mapForm() {
  const m = draft;
  return `<form class="rm-form" data-kind="map" onsubmit="return false">
    <div class="rm-form-head"><h2>${esc(t("MapSettings"))}</h2>
      <button type="button" data-act="done" class="primary"><i class="fa-solid fa-check"></i> ${esc(t("Done"))}</button></div>
    <label>${esc(t("Name"))}<input type="text" data-field="name" value="${esc(m.name)}"></label>
    <label>${esc(t("Description"))}<textarea data-field="description" rows="4">${esc(m.description)}</textarea></label>
    <div class="rm-label">${esc(t("WhoSeesMap"))}</div>
    ${visibilityPicker("access", m.access, { forMap: true })}
    <p class="hint">${esc(t("AccessHint"))}</p>
    <div class="rm-row">
      <label>${esc(t("Theme"))}<select data-field="theme">
        <option value="light" ${m.theme === "light" ? "selected" : ""}>${esc(t("ThemeLight"))}</option>
        <option value="dark" ${m.theme === "dark" ? "selected" : ""}>${esc(t("ThemeDark"))}</option></select></label>
    </div>
    <label class="rm-check"><input type="checkbox" data-field="curved" ${m.curved ? "checked" : ""}> ${esc(t("Curved"))}</label>
    <label class="rm-check"><input type="checkbox" data-field="sizeByDegree" ${m.sizeByDegree ? "checked" : ""}> ${esc(t("SizeByDegree"))}</label>

    <h3>${esc(t("ElementTypes"))}</h3>
    <div class="rm-types">${m.elementTypes.map(x => `<div class="rm-inline" data-etype="${x.id}">
      <input type="color" data-field="etColor" value="${esc(x.color)}">
      <input type="text" data-field="etName" value="${esc(x.name)}">
      <select data-field="etShape">${SHAPES.map(s => `<option value="${s}" ${x.shape === s ? "selected" : ""}>${esc(t(`Shape.${s}`))}</option>`).join("")}</select>
      <button type="button" data-act="etype-del" title="${esc(t("Delete"))}"><i class="fa-solid fa-xmark"></i></button></div>`).join("")}
      <button type="button" data-act="etype-add"><i class="fa-solid fa-plus"></i> ${esc(t("AddType"))}</button></div>

    <h3>${esc(t("ConnectionTypes"))}</h3>
    <div class="rm-types">${m.connectionTypes.map(x => `<div class="rm-inline" data-ctype="${x.id}">
      <input type="color" data-field="ctColor" value="${esc(x.color)}">
      <input type="text" data-field="ctName" value="${esc(x.name)}">
      <select data-field="ctStyle" title="${esc(t("LineStyle"))}">${LINE_STYLES.map(s => `<option value="${s}" ${x.style === s ? "selected" : ""}>${esc(t(`Line.${s}`))}</option>`).join("")}</select>
      <select data-field="ctDir" title="${esc(t("Direction"))}">${DIRECTIONS.map(s => `<option value="${s}" ${x.direction === s ? "selected" : ""}>${esc(t(`Dir.${s}`))}</option>`).join("")}</select>
      <button type="button" data-act="ctype-del" title="${esc(t("Delete"))}"><i class="fa-solid fa-xmark"></i></button></div>`).join("")}
      <button type="button" data-act="ctype-add"><i class="fa-solid fa-plus"></i> ${esc(t("AddType"))}</button></div>

    <h3>${esc(t("Share"))}</h3>
    <div class="rm-actions">
      <button type="button" data-act="copy-map-link"><i class="fa-solid fa-link"></i> ${esc(t("CopyLink"))}</button>
      <button type="button" data-act="copy-enricher"><i class="fa-solid fa-book-open"></i> ${esc(t("CopyEnricher"))}</button>
    </div>
    <div class="rm-actions">
      <button type="button" data-act="export-json"><i class="fa-solid fa-file-export"></i> JSON</button>
      <button type="button" data-act="export-svg"><i class="fa-solid fa-image"></i> SVG</button>
      <button type="button" data-act="unpin-all"><i class="fa-solid fa-thumbtack-slash"></i> ${esc(t("UnpinAll"))}</button>
    </div>
    <div class="rm-actions"><button type="button" data-act="delete-map" class="danger"><i class="fa-solid fa-trash"></i> ${esc(t("DeleteMap"))}</button></div>
  </form>`;
}

/* ---------- panel events ---------- */

async function onPanelClick(ev) {
  const a = ev.target.closest("[data-act]");
  if (!a) return;
  const act = a.dataset.act;
  const sel = selection;
  switch (act) {
    case "close-panel":
      if (editing) {
        editing = false;
        return renderPanel();
      }
      if (selected.length) return select(null);
      panelHidden = true;
      document.body.classList.add("rm-panel-hidden");
      return;
    case "edit":
      editing = true;
      return renderPanel();
    case "edit-map":
      selection = null;
      graph.select(null);
      editing = true;
      return renderPanel();
    case "done":
      editing = false;
      return renderPanel();
    case "goto":
      if (a.dataset.id) select({ kind: "element", id: a.dataset.id }, { center: true });
      return;
    case "select-conn":
      return select({ kind: "connection", id: a.dataset.id });
    case "tag":
      return setTagFilter(a.dataset.tag);
    case "focus":
      return graph.setFocus([sel.id], graph.focus?.degree ?? 1);
    case "focus-sel":
      return graph.setFocus(selIds("element").length ? selIds("element") : selIds("connection").flatMap(id => [conn(id)?.from, conn(id)?.to]).filter(Boolean), graph.focus?.degree ?? 1);
    case "bulk-pin":
      return setPinned(true);
    case "bulk-unpin":
      return setPinned(false);
    case "bulk-dir":
      return setDirection(a.dataset.dir);
    case "bulk-reverse":
      return reverseSelected();
    case "export-csv":
      return exportCSV();
    case "open-doc":
      return openFoundryDoc(el(sel.id)?.uuid);
    case "copy-el-link":
      return copy(mapLink(currentId, sel.id));
    case "copy-map-link":
      return copy(mapLink(currentId));
    case "copy-enricher":
      return copy(`@RelMap[${currentId}]{${draft.name}}`);
    case "pin":
      return graph.togglePin(sel.id);
    case "delete":
      return deleteSelection();
    case "swap":
      return change(m => {
        const c = m.connections.find(x => x.id === sel.id);
        if (c) [c.from, c.to] = [c.to, c.from];
      });
    case "connect-to":
      return pickConnectTarget(sel.id);
    case "upload": {
      const path = await uploadImage();
      if (path) change(m => {
        const e = m.elements.find(x => x.id === sel.id);
        if (e) e.image = path;
      });
      return;
    }
    case "field-add":
      return change(m => m.elements.find(x => x.id === sel.id)?.fields.push({ key: "", value: "" }));
    case "field-del": {
      const i = Number(a.closest("[data-index]").dataset.index);
      return change(m => m.elements.find(x => x.id === sel.id)?.fields.splice(i, 1));
    }
    case "etype-add":
      return change(m => m.elementTypes.push({ id: randomId(8), name: t("NewType"), color: PALETTE[m.elementTypes.length % PALETTE.length], shape: "circle" }));
    case "ctype-add":
      return change(m => m.connectionTypes.push({ id: randomId(8), name: t("NewType"), color: PALETTE[(m.connectionTypes.length + 4) % PALETTE.length], style: "solid", direction: "directed" }));
    case "etype-del": {
      const id = a.closest("[data-etype]").dataset.etype;
      return change(m => {
        m.elementTypes = m.elementTypes.filter(x => x.id !== id);
        for (const e of m.elements) if (e.type === id) e.type = null;
      });
    }
    case "ctype-del": {
      const id = a.closest("[data-ctype]").dataset.ctype;
      return change(m => {
        m.connectionTypes = m.connectionTypes.filter(x => x.id !== id);
        for (const c of m.connections) if (c.type === id) c.type = null;
      });
    }
    case "export-json":
      return download(JSON.stringify({ format: MOD, version: 1, map: draft }, null, 2), "application/json", `${slug(draft.name)}.json`);
    case "export-svg":
      return download(graph.exportSVG(), "image/svg+xml", `${slug(draft.name)}.svg`);
    case "unpin-all":
      change(m => m.elements.forEach(e => (e.fixed = false)), { panel: false });
      return graph.relayout(1, { unpin: true });
    case "delete-map": {
      if (!(await confirmBox(t("DeleteMap"), t("DeleteMapConfirm", { name: draft.name })))) return;
      clearTimeout(saveTimer);
      saveTimer = null;
      delete maps[currentId];
      await writeAll();
      return openMap(null);
    }
  }
}

/** Live edits from the form: text fields while typing, without re-rendering the panel. */
function onPanelInput(ev) {
  const f = ev.target.dataset?.field;
  if (!f || ev.target.type === "checkbox" || ev.target.tagName === "SELECT") return;
  applyField(ev.target, false);
}

function onPanelChange(ev) {
  const bulk = ev.target.dataset?.bulk;
  if (bulk && editable() && ev.target.value) {
    const ids = new Set(selIds(bulk === "etype" ? "element" : "connection"));
    const v = ev.target.value;
    return change(m => (bulk === "etype" ? m.elements : m.connections).forEach(x => ids.has(x.id) && (x.type = v)));
  }
  if (!ev.target.dataset?.field) return;
  const rerender = ev.target.tagName === "SELECT" || ev.target.type === "checkbox";
  applyField(ev.target, rerender);
}

function applyField(input, rerender) {
  const form = input.closest(".rm-form");
  if (!form || !editable()) return;
  const f = input.dataset.field;
  const v = input.type === "checkbox" ? input.checked : input.value;
  const kind = form.dataset.kind;
  const id = form.dataset.id;
  if (kind === "bulk") {
    // Several items: the visibility picker applies to all of them.
    const ids = new Set(selected.map(x => x.id));
    const key = f.split(".")[0];
    const users = [...input.closest(".rm-vis").querySelectorAll('input[type="checkbox"]:checked')].map(x => x.value);
    const mode = input.closest(".rm-vis").querySelector("select").value;
    change(m => [...m.elements, ...m.connections].forEach(x => {
      if (ids.has(x.id)) x[key] = { mode, users: [...users] };
    }), { panel: false });
    input.closest(".rm-vis").querySelector(".rm-vis-users").classList.toggle("hidden", mode !== "users");
    return;
  }
  change(m => {
    const target = kind === "element" ? m.elements.find(x => x.id === id) : kind === "connection" ? m.connections.find(x => x.id === id) : m;
    if (!target) return;
    if (f.endsWith(".mode")) {
      const key = f.split(".")[0];
      target[key].mode = v;
      return;
    }
    if (f.endsWith(".user")) {
      const key = f.split(".")[0];
      const set = new Set(target[key].users);
      if (input.checked) set.add(input.value);
      else set.delete(input.value);
      target[key].users = [...set];
      return;
    }
    switch (f) {
      case "tags":
        target.tags = String(v).split(",").map(s => s.trim()).filter(Boolean);
        break;
      case "size":
        target.size = Math.min(4, Math.max(0.4, Number(v) || 1));
        break;
      case "color":
        target.color = v;
        form.querySelector('[data-field="useTypeColor"]').checked = false;
        break;
      case "useTypeColor":
        target.color = v ? "" : form.querySelector('[data-field="color"]').value;
        break;
      case "type":
        target.type = v || null;
        break;
      case "fieldKey":
      case "fieldValue": {
        const i = Number(input.closest("[data-index]").dataset.index);
        if (target.fields[i]) target.fields[i][f === "fieldKey" ? "key" : "value"] = v;
        break;
      }
      case "etColor":
      case "etName":
      case "etShape": {
        const x = m.elementTypes.find(y => y.id === input.closest("[data-etype]").dataset.etype);
        if (x) x[{ etColor: "color", etName: "name", etShape: "shape" }[f]] = v;
        break;
      }
      case "ctColor":
      case "ctName":
      case "ctStyle":
      case "ctDir": {
        const x = m.connectionTypes.find(y => y.id === input.closest("[data-ctype]").dataset.ctype);
        if (x) x[{ ctColor: "color", ctName: "name", ctStyle: "style", ctDir: "direction" }[f]] = v;
        break;
      }
      default:
        target[f] = v;
    }
  }, { panel: false });
  if (f.endsWith(".mode")) input.closest(".rm-vis").querySelector(".rm-vis-users").classList.toggle("hidden", v !== "users");
  if (rerender && !f.endsWith(".mode") && !f.endsWith(".user") && f !== "useTypeColor" && f !== "color") renderPanel();
}

async function pickConnectTarget(fromId = null) {
  const others = draft.elements.filter(e => e.id !== fromId).sort((a, b) => a.label.localeCompare(b.label));
  if (others.length < (fromId ? 1 : 2)) return toast("warn", t("NothingToConnect"));
  const res = await modal(fromId ? t("ConnectTo") : t("NewConnection"), `
    ${fromId ? "" : `<label>${esc(t("From"))}<input type="text" name="from" list="rm-el-list" autofocus autocomplete="off" placeholder="${esc(t("Search"))}"></label>`}
    <label>${esc(fromId ? t("Element") : t("To"))}<input type="text" name="q" list="rm-el-list" ${fromId ? "autofocus" : ""} autocomplete="off" placeholder="${esc(t("Search"))}"></label>
    <datalist id="rm-el-list">${others.map(e => `<option value="${esc(e.label)}"></option>`).join("")}</datalist>
    <label>${esc(t("Type"))}<select name="type">${draft.connectionTypes.map(x => `<option value="${x.id}">${esc(x.name)}</option>`).join("")}<option value="">—</option></select></label>
    <label class="rm-check"><input type="checkbox" name="reverse"> ${esc(t("ReverseHint"))}</label>`, [
    { label: t("Connect"), value: f => ({ from: f.elements.from?.value.trim(), q: f.elements.q.value.trim(), type: f.elements.type.value, reverse: f.elements.reverse.checked }) },
    { label: t("Cancel"), value: () => null }
  ]);
  if (!res?.q) return;
  const find = q => others.find(e => e.label === q) ?? others.find(e => e.label.toLowerCase().includes(q.toLowerCase()));
  if (!fromId) {
    fromId = res.from ? find(res.from)?.id : null;
    if (!fromId) return toast("warn", t("NotFound"));
  }
  const target = find(res.q);
  if (!target || target.id === fromId) return toast("warn", t("NotFound"));
  const id = randomId();
  const [from, to] = res.reverse ? [target.id, fromId] : [fromId, target.id];
  change(m => m.connections.push({ id, from, to, type: res.type || null, label: "", description: "", direction: "", visibility: { mode: "all", users: [] } }), { panel: false });
  select({ kind: "connection", id }, { edit: true });
}

/* ---------- stage: toolbar, legend, focus, search ---------- */

function setConnectMode(on) {
  if (!graph) return;
  graph.connectMode = on;
  $('.rm-toolbar [data-act="connect"]')?.classList.toggle("active", on);
  document.body.classList.toggle("rm-connecting", on);
}

function onStageClick(ev) {
  const a = ev.target.closest("[data-act]");
  if (!a || !graph) return;
  switch (a.dataset.act) {
    case "add":
      return addElement();
    case "connect":
      return setConnectMode(!graph.connectMode);
    case "new-connection":
      return newConnection();
    case "help":
      return showHelp();
    case "layout":
      return graph.relayout(1);
    case "settings":
      selection = null;
      graph.select(null);
      editing = editable();
      panelHidden = false;
      document.body.classList.remove("rm-panel-hidden");
      return renderPanel();
    case "panel":
      panelHidden = !panelHidden;
      return document.body.classList.toggle("rm-panel-hidden", panelHidden);
    case "zoom-in":
      return graph.zoomBy(1.3);
    case "zoom-out":
      return graph.zoomBy(1 / 1.3);
    case "fit":
      return graph.fit(true);
    case "legend-type": {
      const id = a.dataset.type;
      const hidden = new Set(graph.hiddenTypes);
      if (hidden.has(id)) hidden.delete(id);
      else hidden.add(id);
      graph.setFilters({ hiddenTypes: hidden });
      return renderLegend(graph.map);
    }
    case "legend-solo": {
      const id = a.dataset.type;
      const all = [...draft.elementTypes.map(x => x.id), "__none"];
      const solo = graph.hiddenTypes.size === all.length - 1 && !graph.hiddenTypes.has(id);
      graph.setFilters({ hiddenTypes: solo ? [] : all.filter(x => x !== id) });
      return renderLegend(graph.map);
    }
    case "clear-tag":
      return setTagFilter("");
    case "focus-degree":
      return graph.setFocus(graph.focus.ids, Number(a.dataset.degree), { fit: false });
    case "focus-clear":
      graph.setFocus(null);
      return graph.fit(true);
    case "legend-toggle":
      return a.closest(".rm-legend").classList.toggle("collapsed");
  }
}

function renderLegend(shown) {
  const box = $(".rm-legend");
  if (!box || !shown) return;
  const used = new Set(shown.elements.map(e => e.type ?? "__none"));
  const usedC = new Set(shown.connections.map(c => c.type));
  const etypes = draft.elementTypes.filter(x => used.has(x.id));
  const ctypes = draft.connectionTypes.filter(x => usedC.has(x.id));
  const tags = [...new Set(shown.elements.flatMap(e => e.tags))].sort((a, b) => a.localeCompare(b));
  if (!etypes.length && !ctypes.length && !tags.length) {
    box.innerHTML = "";
    return;
  }
  const hidden = graph.hiddenTypes;
  box.innerHTML = `
    <button type="button" class="rm-legend-title" data-act="legend-toggle"><i class="fa-solid fa-list"></i> ${esc(t("Legend"))}</button>
    <div class="rm-legend-body">
      ${etypes.map(x => `<a class="rm-legend-row ${hidden.has(x.id) ? "off" : ""}" data-act="legend-type" data-type="${x.id}" title="${esc(t("LegendHint"))}">
        <svg viewBox="-12 -12 24 24"><path d="${shapePath(x.shape, 8)}" fill="${esc(x.color)}"/></svg>${esc(x.name)}
        <span class="rm-solo" data-act="legend-solo" data-type="${x.id}" title="${esc(t("Solo"))}"><i class="fa-solid fa-filter"></i></span></a>`).join("")}
      ${used.has("__none") && etypes.length ? `<a class="rm-legend-row ${hidden.has("__none") ? "off" : ""}" data-act="legend-type" data-type="__none">
        <svg viewBox="-12 -12 24 24"><circle r="8" fill="#8a8f98"/></svg>${esc(t("NoType"))}</a>` : ""}
      ${ctypes.length ? `<hr>${ctypes.map(x => `<div class="rm-legend-row"><span class="rm-line ${x.style}" style="border-color:${esc(x.color)}"></span>${esc(x.name)}</div>`).join("")}` : ""}
      ${tags.length ? `<hr><select class="rm-tag-filter"><option value="">${esc(t("AllTags"))}</option>
        ${tags.map(tag => `<option value="${esc(tag)}" ${graph.tagFilter === tag ? "selected" : ""}>#${esc(tag)}</option>`).join("")}</select>` : ""}
    </div>`;
  box.querySelector(".rm-tag-filter")?.addEventListener("change", ev => setTagFilter(ev.currentTarget.value));
}

function setTagFilter(tag) {
  graph.setFilters({ tag });
  renderLegend(graph.map);
  renderFocusBar();
}

function renderFocusBar() {
  const box = $(".rm-focusbar");
  if (!box || !graph) return;
  const parts = [];
  if (graph.focus) {
    const name = graph.focus.ids.map(id => graph.nodes.get(id)?.el.label ?? "").join(", ");
    parts.push(`<span><i class="fa-solid fa-crosshairs"></i> ${esc(t("FocusOn", { name }))}</span>
      ${[0, 1, 2, 3].map(d => `<button type="button" data-act="focus-degree" data-degree="${d}" class="${graph.focus.degree === d ? "active" : ""}" title="${esc(t("Degree"))}">${d}</button>`).join("")}
      <button type="button" data-act="focus-clear" title="${esc(t("ClearFocus"))} (\`)"><i class="fa-solid fa-xmark"></i></button>`);
  }
  if (graph.tagFilter) parts.push(`<span><i class="fa-solid fa-tag"></i> #${esc(graph.tagFilter)}</span><button type="button" data-act="clear-tag"><i class="fa-solid fa-xmark"></i></button>`);
  box.innerHTML = parts.join('<span class="rm-sep"></span>');
  box.classList.toggle("on", parts.length > 0);
}

function bindSearch() {
  const input = $(".rm-search input");
  const list = $(".rm-search-results");
  let results = [];
  let index = 0;
  const show = () => {
    list.innerHTML = results.map((r, i) => `<li class="${i === index ? "active" : ""}" data-i="${i}">
      <span class="rm-dot" style="background:${esc(r.color)}"></span>${esc(r.label)}<small>${esc(r.sub)}</small></li>`).join("");
    list.classList.toggle("on", results.length > 0);
  };
  const go = r => {
    if (!r) return;
    input.value = "";
    results = [];
    show();
    input.blur();
    select({ kind: "element", id: r.id }, { center: true });
  };
  input.addEventListener("input", () => {
    const q = input.value.trim().toLowerCase();
    index = 0;
    if (!q || !graph?.map) {
      results = [];
      return show();
    }
    results = graph.map.elements
      .map(e => {
        const type = etype(e.type);
        const hay = [e.label, type?.name, ...e.tags, e.description].join(" ").toLowerCase();
        const score = e.label.toLowerCase().startsWith(q) ? 0 : e.label.toLowerCase().includes(q) ? 1 : hay.includes(q) ? 2 : 9;
        return { id: e.id, label: e.label, sub: type?.name ?? "", color: e.color || type?.color || "#8a8f98", score };
      })
      .filter(r => r.score < 9)
      .sort((a, b) => a.score - b.score || a.label.localeCompare(b.label))
      .slice(0, 10);
    show();
  });
  input.addEventListener("keydown", ev => {
    if (ev.key === "ArrowDown") index = Math.min(results.length - 1, index + 1);
    else if (ev.key === "ArrowUp") index = Math.max(0, index - 1);
    else if (ev.key === "Enter") return go(results[index]);
    else if (ev.key === "Escape") {
      input.value = "";
      results = [];
    } else return;
    ev.preventDefault();
    show();
  });
  list.addEventListener("pointerdown", ev => {
    const li = ev.target.closest("[data-i]");
    if (li) {
      ev.preventDefault();
      go(results[Number(li.dataset.i)]);
    }
  });
  input.addEventListener("blur", () => setTimeout(() => list.classList.remove("on"), 150));
  input.addEventListener("focus", () => results.length && list.classList.add("on"));
}

/* ---------- Foundry links, drops and uploads ---------- */

let channel = null;

function openFoundryDoc(uuid) {
  if (!uuid) return;
  try {
    if (EMBEDDED && window.parent.fromUuid) {
      window.parent.fromUuid(uuid).then(doc => (doc?.sheet ? doc.sheet.render(true) : window.parent.ui.notifications.warn(t("DocMissing"))));
      return;
    }
  } catch {
    /* cross-origin parent: fall through */
  }
  channel ??= new BroadcastChannel(CHANNEL);
  let answered = false;
  const onReply = ev => {
    if (ev.data?.action === "opened" && ev.data.uuid === uuid) {
      answered = true;
      toast("info", ev.data.ok ? t("OpenedInFoundry") : t("DocMissing"));
    }
  };
  channel.addEventListener("message", onReply);
  channel.postMessage({ action: "open", uuid });
  setTimeout(() => {
    channel.removeEventListener("message", onReply);
    if (!answered) toast("warn", t("FoundryNotOpen"));
  }, 900);
}

function bindDrop(stage) {
  stage.addEventListener("dragover", ev => {
    if (!editable()) return;
    ev.preventDefault();
    stage.classList.add("rm-drop");
  });
  stage.addEventListener("dragleave", () => stage.classList.remove("rm-drop"));
  stage.addEventListener("drop", async ev => {
    stage.classList.remove("rm-drop");
    if (!editable()) return;
    ev.preventDefault();
    let data = null;
    try {
      data = JSON.parse(ev.dataTransfer.getData("text/plain"));
    } catch {
      return;
    }
    const uuid = data?.uuid ?? (data?.type && data?.id ? `${data.type}.${data.id}` : null);
    if (!uuid) return;
    const [docType, docId] = uuid.split(".");
    if (uuid.split(".").length !== 2 || !["Actor", "JournalEntry", "Item", "Scene"].includes(docType)) return toast("warn", t("DropWorldOnly"));
    let doc = null;
    try {
      doc = (await request(docType, "get", { query: { _id: docId } }))?.[0];
    } catch (err) {
      console.warn(err);
    }
    if (!doc) return toast("warn", t("DocMissing"));
    const p = graph.toWorld(ev.clientX, ev.clientY);
    const img = doc.img && !/mystery-man|icons\/svg/.test(doc.img) ? doc.img : "";
    const existing = draft.elements.find(e => e.uuid === uuid);
    if (existing) {
      select({ kind: "element", id: existing.id }, { center: true });
      return toast("info", t("AlreadyOnMap"));
    }
    const typeName = { Actor: [t("TypePerson")], JournalEntry: [], Scene: [t("TypePlace")] }[docType] ?? [];
    const type = draft.elementTypes.find(x => typeName.some(n => x.name.toLowerCase() === n.toLowerCase()))?.id ?? draft.elementTypes[0]?.id ?? null;
    addElement({ label: doc.name, image: img, uuid, type, x: Math.round(p.x), y: Math.round(p.y) });
  });
}

async function uploadImage() {
  const file = await new Promise(resolve => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = "image/*";
    input.addEventListener("change", () => resolve(input.files?.[0] ?? null));
    input.click();
  });
  if (!file) return null;
  const dir = `worlds/${world.id}/${MOD}`;
  await emit("manageFiles", { action: "createDirectory", storage: "data", target: dir }, {});
  const fd = new FormData();
  fd.set("source", "data");
  fd.set("target", dir);
  fd.set("upload", file);
  try {
    const res = await fetch(`${ROOT}upload`, { method: "POST", body: fd });
    const json = await res.json();
    if (json.error || !json.path) throw new Error(json.error ?? json.message ?? "upload");
    toast("info", t("Uploaded"));
    return json.path;
  } catch (err) {
    console.error(err);
    toast("error", t("UploadFailed"));
    return null;
  }
}

/* ---------- keyboard: the same shortcuts as Kumu (docs.kumu.io/guides/shortcuts) ---------- */

/** Kumu C: a new connection – between two selected elements, from the selected one, or picked by name. */
function newConnection() {
  if (!editable()) return;
  const els = selIds("element");
  if (els.length === 2) return addConnection(els[0], els[1]);
  return pickConnectTarget(els.length === 1 ? els[0] : null);
}

/** Kumu R: rename the selection. */
function renameSelection() {
  if (!editable() || !selection) return;
  editing = true;
  renderPanel();
  focusLabel();
}

/** Kumu Z: reset selection, focus, filters and modes. */
function resetView() {
  if (!graph) return;
  setConnectMode(false);
  graph.setFilters({ hiddenTypes: [], tag: "" });
  graph.setFocus(null);
  select(null);
  renderLegend(graph.map);
  renderFocusBar();
}

function toggleFullscreen(target) {
  if (document.fullscreenElement) return document.exitFullscreen();
  return target?.requestFullscreen?.().catch(() => toast("warn", t("NoFullscreen")));
}

/** The shortcut list, as shown by "?" (grouped like the Kumu docs). */
const SHORTCUTS = [
  ["Navigation", [["S", "Search"], ["T", "Settings"], ["]", "ZoomIn"], ["[", "ZoomOut"], ["\\ /", "Fit"], ["dblclick", "QuickZoom"],
    ["↑ ↓ ← →", "Pan"], ["Space", "Pause"], ["Tab", "Sidebar"], ["Alt+F", "FullEditor"], ["Shift+Alt+F", "FullCanvas"], ["Z", "Reset"]]],
  ["Editing", [["E", "NewElement"], ["C", "NewConnection"], ["I", "Import"], ["X", "ExportSel"], ["K", "Sketch"], ["R", "Rename"],
    ["Delete", "DeleteSel"], ["Alt+click", "NewElement"], ["Alt+drag", "NewConnection"], ["Ctrl+Z", "Undo"]], true],
  ["Selection", [["A", "SelectAll"], ["Shift+E", "SelectElements"], ["Shift+C", "SelectConnections"], ["Shift+click", "ToggleSel"], ["Esc", "Deselect"]]],
  ["Elements", [["P", "Pin"], ["Alt+P", "Unpin"]], true],
  ["Connections", [["U", "Undirected"], ["D", "Directed"], ["M", "Mutual"], ["Alt+D", "Reverse"]], true],
  ["Layout", [["B", "Bump"], ["O", "Overlap"], ["Alt+O", "OverlapLabels"], ["Shift+Alt+O", "OverlapElements"], ["Q", "Quality"]], true],
  ["Focus", [["0–9", "SetFocus"], ["+", "ExpandFocus"], ["-", "ContractFocus"], ["`", "ClearFocus"], ["hold (map)", "ClearFocus"],
    ["hold (element)", "ExtendFocus"], ["Shift+hold", "ShiftFocus"]]]
];

function showHelp() {
  const html = SHORTCUTS.filter(([, , edit]) => !edit || editable()).map(([group, rows]) => `
    <h4>${esc(t(`Keys.${group}`))}</h4>
    <dl class="rm-keys">${rows.map(([key, what]) => `<dt>${(key.startsWith("hold") || key.startsWith("Shift+hold") ? [key] : key.split(" ")).map(k => `<kbd>${esc(k === "dblclick" ? t("Keys.DblClick") : k.startsWith("hold") ? t("Keys.Hold") + k.slice(4) : k.replace("hold", t("Keys.Hold")))}</kbd>`).join(" ")}</dt>
      <dd>${esc(t(`Keys.Do.${what}`))}</dd>`).join("")}</dl>`).join("");
  modal(t("Shortcuts"), `<div class="rm-help">${html}<p class="hint">${esc(t("Keys.KumuNote"))}</p></div>`, [{ label: "OK", value: () => true }]);
}

function onKey(ev) {
  const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName) || document.activeElement?.isContentEditable;
  if (document.querySelector(".rm-modal-wrap")) return;
  if (ev.key === "Escape" && !typing) {
    if (graph?.connectMode) return setConnectMode(false);
    if (editing) {
      editing = false;
      return renderPanel();
    }
    if (selected.length) return select(null);
    if (graph?.focus) return graph.setFocus(null);
    document.body.classList.remove("rm-drawer-open");
    return;
  }
  if (typing) return;
  // AltGr (Ctrl+Alt) types letters on many keyboards – leave it alone.
  if (ev.ctrlKey && ev.altKey) return;
  const ctrl = ev.ctrlKey || ev.metaKey;
  const alt = ev.altKey;
  const shift = ev.shiftKey;
  const code = ev.code;
  const key = ev.key;
  const letter = /^Key[A-Z]$/.test(code) ? code.slice(3).toLowerCase() : null;
  const handled = () => ev.preventDefault();

  if (ctrl) {
    if (letter === "z") {
      handled();
      return undo();
    }
    if (letter === "f") {
      handled();
      return $(".rm-search input")?.focus();
    }
    return;
  }
  if (key === "?" || (code === "Slash" && shift)) {
    handled();
    return showHelp();
  }
  if (letter === "s" && !alt && !shift) {
    handled();
    return $(".rm-search input")?.focus();
  }
  if (!graph || !draft) return;
  const edit = editable();

  // Navigation
  if (key === "]") return handled(), graph.zoomBy(1.3);
  if (key === "[") return handled(), graph.zoomBy(1 / 1.3);
  if (key === "\\" || key === "/") return handled(), graph.fit(true);
  const pan = { ArrowUp: [0, 80], ArrowDown: [0, -80], ArrowLeft: [80, 0], ArrowRight: [-80, 0] }[key];
  if (pan) return handled(), graph.panBy(...pan);
  if (code === "Space") {
    handled();
    return toast("info", graph.togglePause() ? t("Paused") : t("Resumed"));
  }
  if (key === "Tab") {
    handled();
    panelHidden = !panelHidden;
    return document.body.classList.toggle("rm-panel-hidden", panelHidden);
  }
  if (letter === "f" && alt) return handled(), toggleFullscreen(shift ? $(".rm-stage") : document.documentElement);
  if (letter === "t" && !alt) {
    handled();
    select(null);
    editing = edit;
    panelHidden = false;
    document.body.classList.remove("rm-panel-hidden");
    return renderPanel();
  }
  if (letter === "z" && !alt) return handled(), resetView();

  // Selection
  if (letter === "a" && !alt && !shift) return handled(), selectAll();
  if (letter === "e" && shift && !alt) return handled(), selectAll("element");
  if (letter === "c" && shift && !alt) return handled(), selectAll("connection");

  // Focus
  if (/^Digit[0-9]$/.test(code) && !alt && !shift) {
    handled();
    const degree = Number(code.slice(5));
    const ids = selIds("element").length ? selIds("element") : graph.focus?.ids;
    return ids?.length ? graph.setFocus(ids, degree) : toast("info", t("SelectFirst"));
  }
  if ((key === "+" || key === "=") && graph.focus) return handled(), graph.setFocus(graph.focus.ids, graph.focus.degree + 1, { fit: false });
  if ((key === "-" || key === "_") && graph.focus) return handled(), graph.setFocus(graph.focus.ids, graph.focus.degree - 1, { fit: false });
  if (key === "`" || code === "Backquote") return handled(), graph.setFocus(null);

  // Style / layout
  if (letter === "q" && !alt) {
    handled();
    const low = graph.svg.classList.toggle("rm-lowq");
    return toast("info", low ? t("QualityLow") : t("QualityHigh"));
  }
  if (letter === "x" && !alt) return handled(), exportCSV();

  if (!edit) return;

  // Editing
  if ((key === "Delete" || key === "Backspace") && selected.length) return handled(), deleteSelection();
  if (letter === "e" && !alt && !shift) return handled(), addElement();
  if (letter === "c" && !alt && !shift) return handled(), newConnection();
  if (letter === "i" && !alt) return handled(), importFile();
  if (letter === "k" && !alt) return handled(), setConnectMode(!graph.connectMode);
  if (letter === "r" && !alt) return handled(), renameSelection();
  if (letter === "l" && !alt) return handled(), toast("info", t("NoLoops"));
  if (letter === "p") return handled(), setPinned(!alt);
  if (letter === "u" && !alt) return handled(), setDirection("undirected");
  if (letter === "d" && alt) return handled(), reverseSelected();
  if (letter === "d") return handled(), setDirection("directed");
  if (letter === "m" && !alt) return handled(), setDirection("mutual");
  if (letter === "b" && !alt) return handled(), graph.relayout(0.35);
  if (letter === "o") return handled(), graph.removeOverlap(alt && shift ? "elements" : alt ? "labels" : "both");
}

/* ---------- start ---------- */

async function start() {
  let ok = false;
  for (let attempt = 0; attempt < 2 && !ok; attempt++) {
    try {
      if (attempt > 0 || !cookie("session")) await fetch(`${ROOT}join`, { credentials: "same-origin", cache: "no-store" });
      await connect();
      ok = !!session?.sessionId;
    } catch {
      ok = false;
    }
  }
  if (!ok) {
    $("#rm-app").innerHTML = `<div class="rm-login"><form><h1>${esc(t("Title"))}</h1><p class="rm-error">${esc(t("Web.WorldOffline"))}</p></form></div>`;
    return;
  }
  if (!session?.userId) return showLogin();
  world = (await emit("getJoinData"))?.world ?? null;
  user = (await request("User", "get", { query: { _id: session.userId } }))?.[0] ?? null;
  if (!user) return showLogin();
  await Promise.all([loadMaps(), loadUsers()]);
  renderShell();
  setStatus(true);
  const [wanted, elementId] = location.hash.slice(1).split("/");
  const list = listVisibleMaps(maps, user);
  if (wanted && maps[wanted]) openMap(wanted, elementId);
  else if (list.length === 1) openMap(list[0].id);
  else openMap(null);
}

async function init() {
  try {
    lang = JSON.parse(localStorage.getItem("core.language") ?? "null") || navigator.language?.slice(0, 2) || "en";
  } catch {
    lang = "en";
  }
  strings = await fetch(`${BASE}lang/${lang}.json`).then(r => (r.ok ? r.json() : null)).catch(() => null);
  if (!strings) {
    lang = "en";
    strings = await fetch(`${BASE}lang/en.json`).then(r => r.json());
  }
  document.documentElement.lang = lang;
  if (EMBEDDED) document.body.classList.add("rm-embedded");
  const fa = document.createElement("link");
  fa.rel = "stylesheet";
  fa.href = `${ROOT}fonts/fontawesome/css/all.min.css`;
  document.head.append(fa);
  await loadScript(`${ROOT}scripts/socket.io.min.js`);
  window.addEventListener("hashchange", () => {
    const [id, elementId] = location.hash.slice(1).split("/");
    if (!user) return;
    if (id !== (currentId ?? "")) openMap(id || null, elementId);
    else if (elementId && elementId !== selection?.id) select({ kind: "element", id: elementId }, { center: true });
  });
  document.addEventListener("keydown", onKey);
  await start();
}

init();
