# LiDAR robot — projektstátusz

- Integrációs ág: `movement-configuration`.
- Kiinduló állapot rögzítve: 2026-12-01.
- Elsődleges cél: [webes célkijelöléstől a fizikai megállásig](ROADMAP.md#leadási-cél).
- Következő lépés: a kézi vezérlés és a térképes Workspace átfedő fájljainak
  összevetése az integráció előtt. Kódintegráció és Pi-művelet még nem történt
  ennek a dokumentációs körnek a részeként.

## Kiinduló állapot és bizonyíték

| Terület | Ellenőrzött állapot | Korlát vagy következő ellenőrzés |
| :-- | :-- | :-- |
| Bejelentkezés és alapinfrastruktúra | A Node auth kiszolgáló és a Node-RED a Pi-ellenőrzéskor futott; a jelenlegi ág helyi auth- és Workspace-próbái átmentek. | A Node-RED végpontok és az átvett térképkatalógus integrált Pi-próbája még nyitott. |
| Négyirányú kézi vezérlés | A `movement-configuration` kiinduló commitja, `0928f9e`, tartalmazza a Workspace-panelt, a ROS-illesztőt és a motorvezérlőt. Az ideiglenes [Pi-próbán](../workspace-manual-control.md#pi-próba-kerékmozgás-a-workspace-ből) a kezelő mind a négy irányban igazolta a valódi, talajon történő mozgást. | A mechanikai megállási idő nincs mérve. A Pi-ellenőrzéskor a két új kézi vezérlő unit nem volt telepítve, és a Pi-n lévő régebbi motorvezérlő fájl eltért a branch fájljától. |
| Élő térkép és mentés | A térképes ág (`feat/workspace-map-context`, `28334c8`) élő LiDAR-t és SLAM-rácsot jelenít meg, és csak útvonalat tervez. A Pi-n az asztali YAML–PGM térkép mentése és visszatöltése igazolt: a betöltött rács mind a 11 520 cellája egyezett. | Nem teljes szobafelmérés. Az akkori visszatöltéskor friss AMCL-minta nem volt; a bemutató helyszínén a térkép illeszkedését és a lokalizációt újra kell mérni. |
| Nav2 és megszakítás | Egy korábbi, izolált Pi-próbában valódi Nav2-útvonal jelent meg a Workspace-ben, hajtás nélkül. Az opt-in állópróba kódja a térképes worktree-ben van; a diagnosztikai sebességtéma szándékosan nincs a hajtásra kötve. Egy korábbi cél eljutott a Nav2-höz, de a tervező nem talált járható utat. | Aktív cél sikeres megszakítása a valódi Nav2-vel és fizikai célba érés még nincs igazolva. Az állópróba nem hajtásintegráció. |
| Pi-oldali ROS-konfiguráció | A Pi-n megvan az RF2O, a `robot/launch/robot_navigation.launch.py`, valamint a Nav2-, EKF- és SLAM-konfiguráció. A Pi-n ellenőrzött kiinduló Git-commit `e7140df`; a navigációs launch és a konfigurációk nem követett fájlok. | Az alapértelmezett `szoba_terkep.yaml` hiányzik. A leállított régi `robot-bringup.service` Humble-t keres a Jazzy gépen. Az integrált próba előtt rögzíteni kell a használt konfigurációt és térképet. |
| Térképkezelés és automatizálás | A térképkatalógus és az aktív ROS-térkép külön működik; a régi Node-RED Go Home flow kódban megvan. | Az aktív térkép és a bázis összekötése, a Go Home végigpróbálása, tiltott zónák, automatikus indulás és akkumulátor-telemetria a [teljes roadmap](ROADMAP.md#a-teljes-projekt-mérföldkövei) részei. |

## Integráció előtt

- A térképes ág commitjai és a helyi állópróba változásai nincsenek egyesítve a
  `movement-configuration` ággal. A `feat/workspace-manual-control` külön
  worktree-jében is vannak eltérő, commitolatlan módosítások. A két munkafa
  egyedi munkáját meg kell őrizni; a közös webes, szerver- és telepítési fájlokat
  tételesen kell összevetni.
- Nyitott: pontos bemutatóidőpont, helyszíni hardverfelelős, bejárható pálya és
  olyan kapcsolat, amely nem korlátozza a mozgást. A fizikai próbához előre meg
  kell állapodni a célpontosságban és a megállási feltételben; a jelenlegi 18 cm
  Nav2-beállítás nem mért pontosság.

## Lefuttatott helyi ellenőrzések

| Parancs | Eredmény |
| :-- | :-- |
| `cd lidar-robot/server && npm run check && npm test` | A JS-szintaxis rendben; 102 teszt sikeres, 0 hiba. |
| `cd lidar-robot && PYTHONDONTWRITEBYTECODE=1 python3 -m unittest discover -s robot/tests` | 28 teszt sikeres. |
| `cd lidar-robot/server && PLAYWRIGHT_CORE="$HOME/.pi/agent/extensions/browser/node_modules/playwright-core" node --test test/manual-control-browser.cjs` | A Chromium-próba sikeres: helyi auth kiszolgáló és szimulált motor; nem fizikai próba. |

Az eredmények a dokumentáció rögzítésekor ellenőrzött `movement-configuration`
ághoz tartoznak. Az integrált térképezési és navigációs tesztek, a robotoldali
megszakítás és a felügyelt gurulás továbbra is tervezett ellenőrzések.
