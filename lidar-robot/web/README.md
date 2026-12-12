# Webes felület

A kiszolgált könyvtár a `public/`. A böngésző közvetlenül tölti be a fájlokat,
nincs külön build. A forrásokat a `public/src/` alatt módosítsd, ne a `web/src/` mappában.

| Oldal | Kód a `public/src/` alatt |
| --- | --- |
| [Belépés](../docs/auth.md) – `auth.html` | `auth.js`, `session.js`, `auth.css` |
| [Térképválasztás](../docs/map-selection.md) – `index.html` | `maps.js`, `map-library.js`, `map-storage.js`, `maps.css` |
| [Workspace](../docs/workspace-live.md) – `workspace.html` | `app.js`, `workspace-*.js`, `live-map.js`, `style.css` |

A [helyi indítási útmutató](../../README.md#try-it-locally) két módot mutat:
a Node-kiszolgálóval a valódi belépést és a mintakatalógust, a statikus demóval
a beépített radart és a mintatérképeket próbálhatod ki. Egyik sem igényel robotot.

Új oldalnál ellenőrizd a [szerveres hozzáférési szabályokat](../server/README.md#static-hosting-and-the-page-gate).
A böngészőben végzett átirányítás önmagában nem védi az oldalt.
