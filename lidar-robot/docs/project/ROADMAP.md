# LiDAR robot — roadmap

- Integrációs ág: `movement-configuration`.
- Leadási ablak: hét nap; a pontos bemutatóidőpont még nincs rögzítve.
- Kiinduló állapot és bizonyítékok: [STATUS.md](STATUS.md).
- Műszaki dokumentumok: [architektúra](../architecture.md), [interfész](../interface.md), [telepítés](../../deploy/README.md).

## Leadási cél

A bejelentkezett kezelő a Workspace-ben betöltött valós térképen kijelöl egy szabad
célt. Külön indítás után a robot fizikailag elindul a cél felé, megközelíti, majd
megáll. A bemutató egy előre felmért, szabad pályán, helyszíni felügyelettel történik.

| Nap | Eredmény | Feltétel a következő lépéshez |
| :-- | :-- | :-- |
| **1–2.** | Párhuzamosan: a kézi vezérlés és a térképes Workspace összeillesztése; a Pi-n használt Nav2-konfiguráció azonosítása és egy bejárható pálya felmérése. | A meglévő munkafák változásai megmaradnak. A bejelentkezés és a kézi vezérlés működik az integrált változatban. A pálya térképe menthető és visszatölthető, a kezdőhelyen friss, a valósághoz illeszkedő lokalizáció van. |
| **3.** | Navigációs próba fizikailag lekapcsolt motortáppal. | A Workspace és a Nav2 ugyanazt a térképet és pózt használja. A Nav2 elfogad egy szabad célt, a STOP pedig igazoltan megszakít egy aktív célt. Falra, ismeretlen cellára vagy elavult pózzal nem indulhat navigáció. |
| **4–5.** | Külön jóváhagyott, felügyelt gurulás a kijelölt célhoz. | A kézi és az automatikus vezérlés nem adhat egyszerre hajtásparancsot. A helyszíni leállítás és a kapcsolatvesztésre történő megállás ellenőrzött. A robot két egymást követő próbán ténylegesen elindul, és az előre egyeztetett tűrésen belül megáll. A végpozíció hibáját és a megállási viselkedést feljegyezzük; a Nav2 sikerjelzése önmagában nem elég. |
| **6–7.** | Regressziós ellenőrzés, ismételhető demó és átadási leírás. | Az integrált állapoton lefutnak a Node-, Python- és releváns böngészős próbák. A Pi-indítás, a térkép és a bemutató megismételhető az átadási leírás alapján. A 7. nap tartalék, nem új fejlesztési nap. |

**Döntési pont a 3. nap végén:** igazolt lokalizáció, aktív cél megszakítása és
biztonságos helyszíni körülmények nélkül nincs gurulási próba. Ilyenkor a kézi
vezérlés és a mentett térképes útvonaltervezés a tartalékbemutató; ez nem
teljesített fizikai célba érés.

## A teljes projekt mérföldkövei

| Eredeti fázis | Cél | Elfogadási feltétel |
| :-- | :-- | :-- |
| **1. Infrastruktúra és webes alapok** | Hálózat, LiDAR-eszközjogok, ROS 2 Jazzy, webes auth, Node-RED és fejlesztői bridge-ek. | Dokumentált Pi-indítás, működő bejelentkezés és friss `/scan` a roboton; a statikus demó nem kerüli meg a sessionkaput. |
| **2. Élő LiDAR és webes integráció** | Élő radar, térkép és dokumentált robot–web interfész; Node-RED integráció. | A Workspace valódi és egyértelműen jelölt élő adatot mutat; a demo és az offline állapot megkülönböztethető. A térképkatalógus és a Node-RED adatforrás integrált ellenőrzése megismételhető. |
| **3. Hajtás, IMU és odometria** | Meglévő motorvezérlő és webes teleop megtartása; IMU/EKF, odometria és az enkóderes visszacsatolás felmérése, integrálása. | Négy helyes kézi irány, ellenőrzött leállítás és a ROS-gráfban friss odometria. A felhasznált odometriaforrás és az enkóderes bővítés állapota dokumentált. |
| **4. SLAM és Nav2** | Térkép mentése, visszatöltése, lokalizáció, útvonaltervezés és fizikai célba érés. | A fenti leadási próbák teljesülnek. Egy másik térkép vagy érvénytelen cél nem indít váratlan mozgást. |
| **5. Térképkezelés és automatizálás** | Térképváltás és mentett bázis → Go Home → tiltott zónák → ellenőrzött automatikus indulás és akkumulátor-telemetria. | A kiválasztott térkép és bázis a robot aktív állapotát tükrözi; a visszatérés és a tiltott zónák a már ellenőrzött navigációt használják. Újraindítás nem indít magától mozgást; a telemetria valós mérést mutat. |

Az 5. fázis előkészíthető párhuzamosan, de nem vesz el időt a célba érés és a
leállítás ellenőrzésétől. A teljes projektben megmarad; az egyhetes bemutató
elsődleges elfogadási feltétele a fizikai célba érés. Felügyelet nélküli
használat és webes újratervezés nem része ennek a leadásnak. A további ötletek
külön szerepelnek a [gyökér-README-ben](../../../README.md#10-proposed-web-features-pending-prioritization).

## Ellenőrzési terv

- **Helyben:** a Node tesztek és szintaxisellenőrzés (`npm test`, `npm run check` a
  szerver könyvtárában), az integrált Python tesztcsomagok és a meglévő
  Chromium-próbák. Push előtt a dokumentált [quality gate](../../server/README.md#quality-gate).
- **Pi, motortáp nélkül:** ugyanaz a mentett térkép és friss póz látszik a
  Workspace-ben és a Nav2-ben. Járható út, tiltott célok, célfogadás és tényleges
  megszakítás megfigyelése.
- **Pi, felügyelt fizikai próba:** a helyszíni leállítás és a kapcsolatvesztés
  kezelése után két mért célba érés. A futtatott ellenőrzések és a kihagyott
  próbák külön kerülnek a [státuszba](STATUS.md).
