/* ============================================================
 *  Maxicze's KumuLookAlike – Foundry side
 *  - world setting with all maps (the web page reads and writes it too)
 *  - sidebar tab listing the maps this user may see
 *  - @RelMap[mapId]{text} / @RelMap[mapId/elementId]{text} links in journals and chat
 *  - opens the page in a new browser tab or in a Foundry window (iframe)
 *  - answers the page's "open this document" requests (BroadcastChannel)
 * ============================================================ */

import { MOD, PAGE, CHANNEL, esc, newMap, listVisibleMaps, normalizeMap, canEdit } from "./shared.js";

const TAB = "relationMaps";
const ICON = "fa-solid fa-diagram-project";
const WINDOW_NAME = MOD;

const t = (key, data) => (data ? game.i18n.format(`RELMAPS.${key}`, data) : game.i18n.localize(`RELMAPS.${key}`));
const me = () => ({ _id: game.user.id, role: game.user.role });

export function pageUrl(mapId, elementId) {
  const path = foundry.utils.getRoute(`modules/${MOD}/${PAGE}`);
  return `${location.origin}${path}${mapId ? `#${mapId}${elementId ? `/${elementId}` : ""}` : ""}`;
}

function allMaps() {
  return game.settings.get(MOD, "maps") ?? {};
}

/** Open the page in a browser tab (reused between clicks) or in a Foundry window. */
export function openMap(mapId, elementId, where) {
  where ??= game.settings.get(MOD, "openIn");
  const url = pageUrl(mapId, elementId);
  if (where === "window") return openWindow(url, mapId);
  const w = window.open(url, WINDOW_NAME);
  if (!w) ui.notifications.warn(t("PopupBlocked"));
  else w.focus();
}

let RelMapWindow;
function defineWindow() {
  const { ApplicationV2 } = foundry.applications.api;
  return class extends ApplicationV2 {
    static DEFAULT_OPTIONS = {
      id: "relmaps-window",
      classes: ["relmaps-window"],
      window: { icon: ICON, resizable: true, title: "RELMAPS.Title" },
      position: { width: 1200, height: 780 }
    };

    url = "";

    async _renderHTML() {
      return `<iframe src="${esc(this.url)}" allow="clipboard-write"></iframe>`;
    }

    _replaceHTML(result, content) {
      const frame = content.querySelector("iframe");
      if (frame) {
        if (frame.getAttribute("src") !== this.url) frame.src = this.url;
      } else content.innerHTML = result;
    }
  };
}

function openWindow(url, mapId) {
  RelMapWindow ??= defineWindow();
  const app = foundry.applications.instances.get("relmaps-window") ?? new RelMapWindow();
  app.url = url;
  const name = mapId ? normalizeMap(allMaps()[mapId]).name : "";
  app.options.window.title = name ? `${t("Title")}: ${name}` : t("Title");
  app.render({ force: true });
  if (app.rendered) app.bringToFront?.();
}

/* ---------- sidebar tab ---------- */

function sidebarHTML() {
  const list = listVisibleMaps(allMaps(), me());
  const gm = canEdit(me());
  return `
    <header class="relmaps-head">
      <h2><i class="${ICON}"></i> ${esc(t("Title"))}</h2>
      <div class="relmaps-actions">
        ${gm ? `<button type="button" data-act="new"><i class="fa-solid fa-plus"></i> ${esc(t("NewMap"))}</button>` : ""}
        <button type="button" data-act="page"><i class="fa-solid fa-up-right-from-square"></i> ${esc(t("OpenPage"))}</button>
      </div>
    </header>
    <ol class="relmaps-list">
      ${list.map(m => `<li data-map="${m.id}">
        <a class="relmaps-name" data-act="open" title="${esc(t("OpenInTab"))}"><i class="${ICON}"></i> ${esc(m.name || "…")}</a>
        <span class="relmaps-count">${m.elements.length}</span>
        ${gm ? `<i class="fa-solid ${m.access.mode === "all" ? "fa-users" : m.access.mode === "users" ? "fa-user-group" : "fa-user-secret"}"
          data-tooltip="${esc(m.access.mode === "all" ? t("AccessAll") : m.access.mode === "users" ? t("AccessSome", { n: m.access.users.length }) : t("AccessGM"))}"></i>` : ""}
        <span class="relmaps-row-actions">
          <a data-act="window" data-tooltip="${esc(t("OpenInWindow"))}"><i class="fa-regular fa-window-maximize"></i></a>
          <a data-act="link" data-tooltip="${esc(t("CopyLink"))}"><i class="fa-solid fa-link"></i></a>
          ${gm ? `<a data-act="enricher" data-tooltip="${esc(t("CopyEnricher"))}"><i class="fa-solid fa-book-open"></i></a>` : ""}
        </span>
      </li>`).join("") || `<li class="relmaps-empty">${esc(gm ? t("NoMapsGM") : t("NoMaps"))}</li>`}
    </ol>
    <p class="relmaps-hint">${esc(gm ? t("SidebarHintGM") : t("SidebarHint"))}</p>`;
}

async function onSidebarClick(ev) {
  const a = ev.target.closest("[data-act]");
  if (!a) return;
  const id = a.closest("[data-map]")?.dataset.map;
  switch (a.dataset.act) {
    case "open":
      return openMap(id, null, "tab");
    case "window":
      return openMap(id, null, "window");
    case "page":
      return openMap(null, null, "tab");
    case "link":
      game.clipboard.copyPlainText(pageUrl(id));
      return ui.notifications.info(t("Copied"));
    case "enricher":
      game.clipboard.copyPlainText(`@RelMap[${id}]{${normalizeMap(allMaps()[id]).name}}`);
      return ui.notifications.info(t("Copied"));
    case "new": {
      const name = await foundry.applications.api.DialogV2.prompt({
        window: { title: t("NewMap"), icon: ICON },
        content: `<label>${esc(t("Name"))} <input type="text" name="name" autofocus></label>`,
        ok: { label: t("Create"), callback: (_e, button) => button.form.elements.name.value.trim() },
        rejectClose: false
      });
      if (!name) return;
      const m = newMap(name, game.i18n.lang);
      await game.settings.set(MOD, "maps", Object.assign({}, allMaps(), { [m.id]: m }));
      return openMap(m.id);
    }
  }
}

function defineSidebarTab() {
  const { AbstractSidebarTab } = foundry.applications.sidebar;
  return class RelMapsSidebarTab extends AbstractSidebarTab {
    static tabName = TAB;

    static DEFAULT_OPTIONS = {
      classes: ["relmaps-tab"],
      window: { title: "RELMAPS.Title", icon: ICON }
    };

    async _renderHTML() {
      return sidebarHTML();
    }

    _replaceHTML(result, content) {
      content.innerHTML = result;
    }

    async _onRender(context, options) {
      await super._onRender(context, options);
      if (!this._bound) {
        this.element.addEventListener("click", onSidebarClick);
        this._bound = true;
      }
    }
  };
}

function registerSidebarTab() {
  const Sidebar = foundry.applications.sidebar.Sidebar;
  const tabs = {};
  for (const [key, value] of Object.entries(Sidebar.TABS)) {
    if (key === "settings" && !(TAB in tabs)) tabs[TAB] = { tooltip: "RELMAPS.Title", icon: ICON };
    tabs[key] = value;
  }
  tabs[TAB] ??= { tooltip: "RELMAPS.Title", icon: ICON };
  Sidebar.TABS = tabs;
  CONFIG.ui[TAB] = defineSidebarTab();
}

/* ---------- @RelMap links ---------- */

function registerEnricher() {
  CONFIG.TextEditor.enrichers.push({
    pattern: /@RelMap\[([A-Za-z0-9]+)(?:[/#]([A-Za-z0-9]+))?\](?:\{([^}]*)\})?/g,
    enricher: async match => {
      const [, mapId, elementId, label] = match;
      const m = allMaps()[mapId];
      const a = document.createElement("a");
      a.className = "relmaps-link";
      a.href = pageUrl(mapId, elementId);
      a.target = WINDOW_NAME;
      a.dataset.map = mapId;
      if (elementId) a.dataset.element = elementId;
      const name = label || (m ? normalizeMap(m).name : mapId);
      a.innerHTML = `<i class="${ICON}"></i> ${esc(name)}`;
      if (!m) a.classList.add("broken");
      return a;
    }
  });
  document.addEventListener("click", ev => {
    const a = ev.target.closest("a.relmaps-link");
    if (!a || ev.ctrlKey || ev.metaKey || ev.button !== 0) return;
    ev.preventDefault();
    ev.stopPropagation();
    openMap(a.dataset.map, a.dataset.element, ev.shiftKey ? "window" : undefined);
  }, true);
}

/* ---------- requests from the page ---------- */

function listenToPage() {
  const channel = new BroadcastChannel(CHANNEL);
  channel.addEventListener("message", async ev => {
    if (ev.data?.action !== "open" || !ev.data.uuid) return;
    let ok = false;
    try {
      const doc = await fromUuid(ev.data.uuid);
      if (doc?.testUserPermission?.(game.user, "LIMITED") || game.user.isGM) {
        doc?.sheet?.render(true);
        ok = !!doc?.sheet;
      }
    } catch (err) {
      console.warn(`${MOD} |`, err);
    }
    channel.postMessage({ action: "opened", uuid: ev.data.uuid, ok });
  });
}

/* ---------- hooks ---------- */

Hooks.once("init", () => {
  game.settings.register(MOD, "maps", {
    scope: "world",
    config: false,
    type: Object,
    default: {},
    onChange: () => ui[TAB]?.rendered && ui[TAB].render()
  });
  game.settings.register(MOD, "openIn", {
    name: "RELMAPS.Setting.OpenIn",
    hint: "RELMAPS.Setting.OpenInHint",
    scope: "client",
    config: true,
    type: String,
    choices: { tab: "RELMAPS.Setting.Tab", window: "RELMAPS.Setting.Window" },
    default: "tab"
  });
  registerSidebarTab();
  registerEnricher();
});

Hooks.once("ready", () => {
  listenToPage();
  game.modules.get(MOD).api = { openMap, pageUrl, maps: () => listVisibleMaps(allMaps(), me()) };
});

Hooks.on("updateUser", (u, changes) => {
  if (u.id === game.user.id && "role" in changes && ui[TAB]?.rendered) ui[TAB].render();
});
