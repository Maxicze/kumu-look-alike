# Maxicze's KumuLookAlike

**KumuLookAlike** – Kumu-style relationship maps for Foundry VTT v13 – characters, factions and places as elements, typed and directed connections, force layout, focus, filters and a profile panel for every element. Maps open on **their own page in the browser** (`/modules/kumu-look-alike/index.html`), by a direct link or from inside Foundry.

## Features

- **Elements**: label, type (colour + shape), image, description (simple markdown), tags, custom fields, external link, linked Foundry document, GM notes, size, pin.
- **Connections**: type (colour, solid/dashed/dotted, directed/mutual/undirected), label, description; reverse direction.
- **Kumu-like viewing**: profile panel on the left, search, legend with type filters, tag filter, focus on elements with 0–9 steps of neighbours (click and hold, or 0–9), hover highlighting, zoom/pan/fit, light and dark theme, curved connections, size by number of connections.
- **Editing (GM and Assistant GM)** with the same mouse gestures as Kumu: Alt+click adds an element, Alt+drag from an element draws a connection, sketch mode (K), drag to move and pin, Shift+click to multi-select, click and hold to focus, double-click for quick zoom; drag actors/journals from the Foundry tab onto the map.
- **Kumu keyboard shortcuts** (press `?` for the list): S search, T settings, ] [ zoom, \\ fit, arrows pan, Space pause, Tab sidebar, Alt+F / Shift+Alt+F full screen, Z reset, E element, C connection, I import, X export to Excel (CSV), K sketch, R rename, Del delete, A / Shift+E / Shift+C select, P / Alt+P pin, U / D / M direction, Alt+D reverse, B bump, O / Alt+O / Shift+Alt+O overlap, Q quality, 0–9 focus, + / - expand or contract focus, ` clear focus, Ctrl+Z undo. Loops (L) and view code (Alt+S, .) are not available.
- **Bulk editing** of a multi-selection: type, pin, direction and who sees it.
- **Who sees what**: for every map (GM only / all players / selected players), and for every element and connection (everyone who sees the map / GM only / selected players). A connection is visible only when both its ends are. GMs can preview the map "as seen by" any player.
- **Links**: `index.html#<mapId>` or `index.html#<mapId>/<elementId>`; in journals and chat `@RelMap[mapId]{text}` or `@RelMap[mapId/elementId]{text}` – click opens the page in a browser tab, Shift+click in a Foundry window (default configurable per client).
- **"Open in Foundry"** on an element opens its linked document in the game tab (same browser).
- Import Kumu JSON exports or this module's JSON; export JSON and SVG.
- English and Polish.

## Notes

The page uses the Foundry login: if the game is open in the same browser, no login is needed; otherwise it shows a login form with the Foundry users. Maps are stored in one world setting; visibility is applied by the page and the Foundry client, so it hides spoilers from players in normal use but is not protection against a player who reads raw game data.

## Install

Foundry → Add-on Modules → Install Module → Manifest URL:

```
https://github.com/Maxicze/kumu-look-alike/releases/latest/download/module.json
```

*Not affiliated with or endorsed by Kumu (kumu.io); the name only describes the look and feel.*
