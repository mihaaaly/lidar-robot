# LiDAR robot — projektstátusz

- A `main` integrációjának forrása: `movement-configuration` és annak helyi
  Workspace-változásai. Kiinduló állapot rögzítve: 2026-12-01.
- Alapfunkciók: bejelentkezés, térképkatalógus, élő LiDAR és SLAM-térkép,
  mentett térképen útvonal-előnézet, valamint négyirányú kézi vezérlés.
- **Külön kísérleti profillal sikerült a felügyelt célba érés.** A
  [rövid célkövetés](../workspace-live.md#kísérleti-felügyelt-célkövetés)
  egy valódi próbáján a kezelő és a Nav2 is igazolta a megérkezést.
  Az integrált indítási profilban minden kiválasztott mentett térképen elérhető
  a többirányú, ismételhető célkövetés sikeres lokalizáció után. Az élő SLAM csak tervez.
  A korábbi fizikai próba nem igazolja az új közös indítási profil működését.

## Korábbi integrációs állapot (a felügyelt próba előtt)

- A [motortáp nélküli Nav2-próba](../workspace-live.md#nav2-próba-lekapcsolt-motortáppal)
  külön kapcsolóval indul. A Nav2-integráció ebben a körben helyi; a Pi-re nem
  került új Nav2-próbakód.
- A valódi Nav2 egy aktív célt megszakított a kipróbált pályatérképen,
  fizikailag lekapcsolt motortáppal. A kapcsolatvesztéses próba a valódi
  roboton, majd a felügyelt gurulás még nyitott. A kézi előrepróbán a robot
  jobbra húzott; a súlyelosztás csak
  feltételezett ok, a tényleges út hosszát nem mértük.

## Kiinduló állapot és bizonyíték

| Terület | Ellenőrzött állapot | Korlát vagy következő ellenőrzés |
| :-- | :-- | :-- |
| Bejelentkezés és alapinfrastruktúra | A Node auth kiszolgáló és a Node-RED a Pi-ellenőrzéskor futott; a jelenlegi ág helyi auth- és Workspace-próbái átmentek. | A Node-RED végpontok és az átvett térképkatalógus integrált Pi-próbája még nyitott. |
| Négyirányú kézi vezérlés | A `movement-configuration` kiinduló commitja, `0928f9e`, tartalmazza a Workspace-panelt, a ROS-illesztőt és a motorvezérlőt. Az ideiglenes [Pi-próbán](../workspace-manual-control.md#pi-próba-kerékmozgás-a-workspace-ből) a kezelő mind a négy irányban igazolta a valódi, talajon történő mozgást. | A mechanikai megállási idő nincs mérve. A Pi-ellenőrzéskor a két új kézi vezérlő unit nem volt telepítve, és a Pi-n lévő régebbi motorvezérlő fájl eltért a branch fájljától. |
| Élő térkép és mentés | A térképes ág (`feat/workspace-map-context`, `28334c8`) élő LiDAR-t és SLAM-rácsot jelenít meg, és csak útvonalat tervez. A Pi-n az asztali YAML–PGM térkép mentése és visszatöltése igazolt: a betöltött rács mind a 11 520 cellája egyezett. | Nem teljes szobafelmérés. Az akkori visszatöltéskor friss AMCL-minta nem volt; a bemutató helyszínén a térkép illeszkedését és a lokalizációt újra kell mérni. |
| Nav2 és megszakítás | Egy korábbi, izolált Pi-próbában valódi Nav2-útvonal jelent meg a Workspace-ben, hajtás nélkül. Az opt-in állópróba kódja helyben integrálva van; a diagnosztikai sebességtéma nincs a hajtásra kötve. Egy korábbi cél eljutott a Nav2-höz, de a tervező nem talált járható utat. | Aktív cél sikeres megszakítását a valódi Nav2-vel igazoltuk; a kapcsolatvesztéses esetet és a fizikai célba érést még nem. Az állópróba nem hajtásintegráció. |
| Pi-oldali ROS-konfiguráció | A Pi-n megvan az RF2O, a `robot/launch/robot_navigation.launch.py`, valamint a Nav2-, EKF- és SLAM-konfiguráció. A Pi-n ellenőrzött kiinduló Git-commit `e7140df`; a navigációs launch és a konfigurációk nem követett fájlok. | Az alapértelmezett `szoba_terkep.yaml` hiányzik. A leállított régi `robot-bringup.service` Humble-t keres a Jazzy gépen. Az integrált próba előtt rögzíteni kell a használt konfigurációt és térképet. |
| Térképkezelés és automatizálás | A térképkatalógus és az aktív ROS-térkép külön működik; a régi Node-RED Go Home flow kódban megvan. | Az aktív térkép és a bázis összekötése, a Go Home végigpróbálása, tiltott zónák, automatikus indulás és akkumulátor-telemetria a [teljes roadmap](ROADMAP.md#a-teljes-projekt-mérföldkövei) részei. |

## Integráció határai

- A helyi integráció a `28334c8` álló előnézetet és az annak előzményében lévő
  `17f7978` katalógust vette át. A külön kézi munkafa katalógus-fixture-ét használó
  böngészőteszt-változtatás átkerült; egyik forrásmunkafa sem módosult.
- Az álló Nav2-próba átkerült, a külön élő SLAM-átjáró és a kerékpróba nem.
  A katalógus választása nem kapcsol át ROS-térképet. A kézi vezérlés és az
  előnézet külön ROS-domainen marad; az előnézet nem indít hajtást.
- Nyitott: pontos bemutatóidőpont, helyszíni hardverfelelős, bejárható pálya és
  olyan kapcsolat, amely nem korlátozza a mozgást. A fizikai próbához előre meg
  kell állapodni a célpontosságban és a megállási feltételben; a jelenlegi 18 cm
  Nav2-beállítás nem mért pontosság.

## Lefuttatott helyi ellenőrzések

### A `main` integrációja

- Átment a szintaxis- és típusellenőrzés, 195 Node-teszt, 116 Python-teszt
  és három Chromium-próba. A Node-lefedettség 22.24-en 95,93% sor és
  90,29% ág, 24.22-n 93,93% sor és 88,48% ág.
- Egyazon böngészős munkamenetben, szimulált robotforrásokkal ellenőriztük a
  katalógusból megnyitott Workspace-t, az útvonaltervezést hajtásparancs nélkül,
  valamint a kézi irányokat, a STOP-ot és a kapcsolatvesztési watchdogot.
- A Pi nem volt elérhető: nem történt telepítés vagy új hardveres próba. A Pi
  meglévő ROS-konfigurációját és a helyszíni térképet meg kell őrizni; a
  következő helyszíni ellenőrzéshez lásd a [telepítési leírást](../../deploy/README.md).

### Integrált Workspace — korábbi mérések

| Parancs | Eredmény |
| :-- | :-- |
| `cd lidar-robot/server && npm run check && npm run coverage` | JS-szintaxis rendben; 170 teszt sikeres, 93,54% sor- és 87,69% ág-lefedettség. |
| `npm run typecheck -- --typeRoots <ideiglenes eszközkönyvtár>/node_modules/@types` | Sikeres TypeScript 5.9.3 és Node 22 típusok mellett. |
| `cd lidar-robot/robot && PYTHONDONTWRITEBYTECODE=1 python3 -m unittest discover -s tests` és `PYTHONDONTWRITEBYTECODE=1 python3 -m unittest discover -s preview/tests -t .` | 28 kézi vezérlési és 69 előnézeti teszt sikeres. |
| `node --test test/manual-control-browser.cjs test/workspace-preview-browser.cjs` (a szerver könyvtárából, `PLAYWRIGHT_CORE` beállítva) | Két Chromium-próba sikeres: session, katalógus, szimulált kézi irányok és watchdog; külön az előnézeti térkép, radar és útvonal hajtásparancs nélkül. |

A fenti tesztmérések helyiek, szimulált forrásokkal. A későbbi ideiglenes
Pi-próbán a kézi vezérlést és a Live Mapet vizsgáltuk, nem aktív Nav2-cél
megszakítását.

### Álló Nav2-próba — helyi integráció

- 195 Node-teszt, 88 előnézeti és 28 kézi vezérlési Python-teszt, valamint
  három Chromium-próba ment át szimulált forrásokkal.
- Az indítási tesztek elavult térképet, hiányzó friss pózt, falcellát és
  ismeretlen cellát is elutasítanak. A böngésző nem fogad el régi térképhez
  késve beérkező útvonalat. A `Canceling` és a Nav2 által igazolt `Canceled`
  külön állapot; az életjel elvesztése megszakítási kérést indít.
- Ebben a körben nem történt Pi-telepítés, valódi Nav2-megszakítás vagy
  fizikai próba.

### Pályatérkép — felmérés és tervezés a Pi-n

- Kézzel felmért, lekapcsolt motortápos próbatérkép: 82 × 92 cella, 5 cm/cella.
  A mentett YAML–PGM visszatöltése után mind a 7544 cella egyezett, a `/map`
  egyetlen kiadója a `map_server` volt.
- A meglévő AMCL-kezdőbecsléssel kb. 23 cm eltérés látszott a rögzített
  kezdőpóztól. Egyszeri `/initialpose` után kb. 1,4 cm és 0,2° volt az eltérés,
  és a LiDAR-illeszkedés javult. Ezek becsült, nem fizikai eltérések; az
  egyszeri kezdőbecslés nem módosította a konfigurációt.
- A kezelő igazolta, hogy a **Calculate route** szabad célra szabad területen
  futó szaggatott útvonalat mutatott, fal- és ismeretlen cellánál pedig nem
  engedett tervezést. Ez útvonal-előnézet volt, nem aktív navigációs cél.

### Aktív Nav2-cél megszakítása a Pi-n

- Külön loopback Workspace és ROS-domain, fizikailag lekapcsolt motortáp.
  A `/workspace_stationary/velocity` témát a `controller_server` adta ki,
  nulla feliratkozóval; a próbadomainen nem volt `/cmd_vel` téma.
- A kipróbált pályatérképpel és újra ellenőrzött lokalizációval a vezérlő
  eljutott az aktív útvonalkövetésig. A Nav2 naplója kb. 2,5 másodperccel
  később kliens által kért megszakítást és `Goal canceled` eredményt jelzett.
  Az előnézet állapota `canceled` lett. Nem történt fizikai mozgáspróba.

### Dokumentált kiinduló állapot

| Parancs | Eredmény |
| :-- | :-- |
| `cd lidar-robot/server && npm run check && npm test` | A JS-szintaxis rendben; 102 teszt sikeres, 0 hiba. |
| `cd lidar-robot && PYTHONDONTWRITEBYTECODE=1 python3 -m unittest discover -s robot/tests` | 28 teszt sikeres. |
| `cd lidar-robot/server && PLAYWRIGHT_CORE="$HOME/.pi/agent/extensions/browser/node_modules/playwright-core" node --test test/manual-control-browser.cjs` | A Chromium-próba sikeres: helyi auth kiszolgáló és szimulált motor; nem fizikai próba. |

A fenti kiinduló eredmények a dokumentáció rögzítésekor ellenőrzött
`movement-configuration` ághoz tartoznak. A kapcsolatvesztéses valódi Nav2-próba és a felügyelt
gurulás továbbra is nyitott ellenőrzések.
