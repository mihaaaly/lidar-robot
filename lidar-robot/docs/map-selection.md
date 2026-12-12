# Map Selection — implementáció

A bejelentkezés utáni **főképernyő** (térképválasztó) implementációja a Figma
`LiDAR · Map selection` frame (`43:4131`, 1440 × 1000) alapján.

- Terv és mérések: [`map-selection-plan.md`](map-selection-plan.md)
- Figma: <https://www.figma.com/design/9FySk0KrG1FfdGGjWj8nPN/Untitled?node-id=26-2>
- Auth réteg: [`auth.md`](auth.md)

---

## Fájlok

```text
web/public/
├── index.html                # Map Selection főképernyő (root URL) + inline guard
├── workspace.html            # Sensor Workspace dashboard (a korábbi index.html)
├── assets/icons/             # 14 ikon SVG export a Figmából
│   ├── arrow-right.svg       ├── file.svg          ├── map.svg
│   ├── check.svg             ├── flask-conical.svg ├── search.svg
│   ├── chevron-down.svg      ├── folder-open.svg   ├── unplug.svg
│   ├── crosshair.svg         ├── info.svg          ├── upload.svg
│   ├── layout-grid.svg       └── list.svg
└── src/
    ├── maps.css              # a főképernyő stílusai (a style.css tokenjeire épül)
    ├── maps-data.js          # demo térképkönyvtár: metaadat + Figma-geometria
    ├── map-library.js        # közös demó / szerver katalógus-betöltő
    ├── map-storage.js        # a `lidar.map` közös olvasó/író helperje (DOM nélkül)
    ├── maps.js               # renderelés, kiválasztás, keresés, szűrés, toast
    └── workspace-map.js      # a kiválasztott térkép a workspace page-contextben
```

Nincs build és nincs npm dependency. A betöltési sorrend az `index.html`-ben:
`session.js` → `maps-data.js` → `map-storage.js` → `map-library.js` → `maps.js`; a `workspace.html`
ugyanezt tölti be, a végén a `src/workspace-map.js`-sel. A session-guard inline,
a `<head>`-ben fut (mint a `workspace.html`-en).

---

## Route-ok

| URL | Fájl | Szerep |
| :--- | :--- | :--- |
| `/` (root) | `index.html` | Map Selection — belépés utáni főképernyő |
| `/workspace.html` | `workspace.html` | Sensor Workspace dashboard |
| `/auth.html#/auth*` | `auth.html` | belépés / regisztráció |
| egyik fenti sem | — | session nélkül `auth.html#/auth` |

Az auth átirányítások nem változtak: login/register után továbbra is
`index.html` töltődik — ez most a főképernyő.

---

## A katalógus forrása

Node módban mindkét oldal a sessionvédett, azonos originű `GET /api/maps` végpontot
hívja (`map-library.js`). A szenzor módváltó nem választ másik katalógust. A lista
név szerint rendezett, és név vagy fájlnév alapján kereshető. Csak a forrásból kapott
név, fájlnév és bázispont jelenik meg; nincs geometria, terület, dátum vagy `Recent`.
A betöltésnek, az üres listának és a hibának külön állapota van. Forráshibánál a
**Retry**, lejárt sessionnél a **Sign in** használható; nincs visszaesés demóra.
A [Workspace-ben mentett térképek](workspace-live.md#élő-térkép-mentése) ugyanitt
jelennek meg; amíg nincs bázispont, a panel **Not set** értéket mutat.
A fájlok megnyitása/importja és a robot aktív térképének átállítása nincs bekötve.

Külön statikus hosztingnál a négy mintatérkép és az alább leírt demóinterakciók
megmaradnak, térkép-API-hívás nélkül. A helyi szerveres próba lépései:
[server/README.md](../server/README.md#running-locally).

## Demóadatmodell (`maps-data.js`)

```js
window.MAP_LIBRARY = {
  storageKey: "lidar.map",
  maps: [{
    id: "MAP-001",            // a kártyán és a panelen látható azonosító
    name: "Robotics lab",
    recent: true,             // a "Recent" szűrőhöz
    order: 0,                 // "Last updated" sorrend
    area: "240 m²", areaValue: 240,
    resolution: "0.05 m / px",
    updated / updatedShort,   // kártya / panel formátum
    description, dimensions, frame, baseCoordinates,
    file: { name, format },
    preview: {                // kártya-preview (viewBox 0 0 412 148)
      width, height,
      outline: { x, y, points },     // poligon, a saját origójához képest
      walls: [[x, y, w, h, kind]],   // kind 1 = helyiség, 0 = fal
      base: [x, y],                  // base point közepe
      dots: { radius, spacing }    // scan-pont sugár és pötty-távolság
    },
    hero: { /* ugyanaz 520 × 260-on + labels */ }
  }]
};
```

- A geometria a Figmából átvett koordináták (kártya és nagy előnézet külön,
  mert a designban eltérő léptékben vannak rajzolva).
- Csak a `MAP-001`-nek van explicit `hero` rajza; a többi térkép kártya-geometriája
  rendereléskor illeszkedik a nagy panel 332 × 164-es területére (`fittedHero`).
- A **scan pontok nem assetek**: a renderer a körvonal és a fal-téglalapok élei
  mentén generál pöttyöket (a falak körül ~1 px kifelé tolva, determinisztikus
  jitterrel), a falak pedig föléjük rajzolódnak — így pontosan a Figma
  előnézeteinek „scan halo” mintája jön ki. A sűrűség: `dots.spacing`
  (kártya 4.2, nagy panel 4.6).

> ⚠️ A `MAP-002`…`MAP-004` metaadata (méret, base point, fájlméret) illusztratív:
> a Figma csak a `Robotics lab` panel adatait tartalmazza.

---

## A statikus demó viselkedése

| Interakció | Megvalósítás |
| :--- | :--- |
| Kiválasztás | kattintás, `Enter` / `Space`; a panel és a kártya-állapot azonnal frissül |
| Billentyűzet | `role="listbox"` / `role="option"`, nyilak, `Home`, `End`, roving `tabindex` |
| Keresés | élő szűrés név + ID alapján; találat nélkül üres állapot és „Clear search” |
| Rendezés | natív `<select>`: Last updated / Name (A–Z) / Area (largest first) |
| Szűrők | `All maps` / `Recent`, `aria-pressed`, darabszám az adatból |
| Grid / List | `is-list` osztály a rácson; list nézetben kompakt, 140 px magas sorok |
| Open in Sensor Workspace | Navigálás a `workspace.html`-re csak érvényes, sikeresen mentett `lidar.map` választással (mindkét módban) |
| Sign out | `Session.logout()` → session/hint törlés → `auth.html#/auth` |
| Szenzormód | A statikus demó mindig mintát mutat, élő kapcsoló nélkül. |
| Betöltés | csak a kifejezett választás marad meg; enélkül nincs előre kijelölt térkép |

A kiválasztás sémája:

```js
// localStorage["lidar.map"]
{ "v": 2, "id": "MAP-001", "name": "Robotics lab", "at": 1730000000000 }
```

A sémát egyetlen hely olvassa és írja: a `src/map-storage.js` `window.MapStorage`
objektuma (`KEY`, `read`, `resolve`, `save`). A `maps.js` és a workspace is ezen
keresztül éri el, így a hibakezelés (hiányzó kulcs, hibás JSON, nem-string `id`,
ismeretlen `id`, tiltott `localStorage`) egy helyen van, és DOM nélkül tesztelhető
(`server/test/frontend-map-storage.test.js`).

---

## Workspace map context

A `workspace.html` page-context sávja (a `Sensor Workspace` cím jobb oldalán) a
`localStorage["lidar.map"]` kiválasztást mutatja; a bekötés a `src/workspace-map.js`.

| Elem | Forrás | Üres / érvénytelen állapot |
| :-- | :-- | :-- |
| név | `map.name` | `Live SLAM (default)` |
| azonosító (csak demóban) | `map.id` (mono) | üres, a CSS `:empty` rejti |
| részletek | `map.dimensions + " · base " + map.baseCoordinates` | üres, a CSS `:empty` rejti |
| link | `href="./"` (a `/` térképválasztó), felirata `Change map` | felirata `Choose map` |

- Az azonosítót a `MapStorage.resolve` az aktuálisan betöltött katalógusban
  keresi. Ismeretlen vagy törölt `id` → **Choose map**, nincs automatikus választás.
- A betöltés és a forráshiba külön állapot (`loading`, `error`), a lejárt session
  `signed-out`. A szerveroldali oldalkapu változatlan.
- A [Workspace Live Map](workspace-live.md) a robot által publikált `/map`-ot
  mutatja. A Route planning indításakor a kiválasztott szerveroldali térképet
  a robot tölti be, a LiDAR alapján lokalizál. A **Use live SLAM** törli a
  választást. A puszta kijelölés nem indít ROS-módot vagy mozgást.

---

## Design-eltérések (szándékos)

| # | Eltérés | Ok |
| --- | --- | --- |
| 1 | A headerben megmaradt a **Sign out** ghost gomb | a demó auth miatt a főképernyőről is ki kell tudni lépni; a design headerében nincs rá hely |
| 2 | **List nézet** (a Figmában csak grid van) | a design view-toggle-ja két állapotot sugall; a list nézet kompakt sorokat rajzol |
| 3 | Üres keresés állapot, toast | a Figma nem ábrázolja ezeket az állapotokat |
| 4 | A `MAP-002`…`MAP-004` panel-adatai illusztratívak | a Figma csak egy kiválasztott térképet részletez |

---

## Reszponzív viselkedés

| Szélesség | Elrendezés |
| :--- | :--- |
| ≥ 1440 | 840 (library) + 24 + 520 (panel), 412 × 260 kártyák |
| 1200–1439 | rugalmas library, a kártya-preview `aspect-ratio: 412 / 148` szerint skálázódik |
| ≤ 1199 | egy oszlop: library felül, panel alatta (max. 760 px, középre igazítva) |
| ≤ 960 | 2 oszlopos kártyarács marad |
| ≤ 700 | 1 oszlopos kártyarács, 2 oszlopos metadata |
| ≤ 620 | tördelt legend, a lista nézet oszlopba fordul |

A header/page-context/footer tördelése a `style.css` meglévő media query-jeiből
jön, ezért a főképernyő ugyanazt a viselkedést örökli.

---

## Ellenőrzés

Vizuális egyeztetés a Figma 1440 × 1000-es exportjával (pixel-diff + overlay):
a sávok, a 840/520-as oszlopok, a 412 × 260-as kártyák, a kártya- és panel-geometria
1 px-en belül egyeznek. Az eltérések: a sign-out gomb (1. eltérés), a scan-pont
minta (generált, nem exportált) és a szöveg-rasterizálás.

Funkcionális ellenőrzés (headless Chromium, CDP):

- [x] 4 kártya, alapból `MAP-001` kiválasztva
- [x] kattintás → panel + `aria-selected` + `localStorage` frissül
- [x] keresés (`office` → `MAP-002`), üres állapot, „Clear search”
- [x] `Recent` → `MAP-001`, `MAP-002`; rendezés név szerint helyes sorrendet ad
- [x] list nézet osztály és layout; nyílbillentyű + fókusz működik
- [x] újratöltés után a kiválasztás megmarad
- [x] sign out → `auth.html#/auth`
- [x] nincs vízszintes túlcsordulás 1440 / 1024 / 620 px-en
- [x] nincs konzolhiba egyik nézetben sem

---

## Következő lépések (nem része ennek a szeletnek)

1. Valódi térképkönyvtár: a `maps-data.js` cseréje a robotról jövő
   `map_server` listára / Node-RED SQLite `maps` táblára (lásd `interface.md`).
2. Feltöltés: térképimport (YAML + PGM validáció, mentés a robotra).
3. A scan-pontok generálása helyett élő `/scan` alapú előnézet, ha lesz valós
   ROS kapcsolat.
