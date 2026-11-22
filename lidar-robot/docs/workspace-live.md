# Sensor Workspace — álló robotos előnézet

A demó a beépített mintaradar. A **Live Mode** kizárólag a bejelentkezett Node
webszerveren keresztül éri el a robot adatait. Ha nincs konfigurálva az előnézet,
lejárt a session vagy a szolgáltatás nem érhető el, nem vált vissza észrevétlenül
demóadatra, és nem kapcsolódik a rosbridge-hez.

## Használat

1. A Pi weboldalán jelentkezz be a meglévő webes fiókkal. A térképválasztón
   kattints az **open the Sensor Workspace** linkre, vagy nyisd meg a
   `/workspace.html` címet. Ehhez nem kell térképet importálni vagy választani.
2. Kapcsold be a **Live Mode**-ot. A **Mapping** gomb elindítja az élő térképezést.
   Hagyd mozdulatlanul a robotot az IMU kalibrációja alatt. A **Radar** nézet a
   friss LiDAR-pontokat, a **Live Map** a SLAM-rácsot, a robot pozícióját és a
   rácsra vetített LiDAR-pontokat mutatja. Az odometria és az IMU külön olvasható.
3. A **Route planning** mód ugyanazokat a szenzorokat, de az élő SLAM helyett
   a telepítéskor megadott mentett térképet és az AMCL-t használja. A telepített
   próbatérképhez a robot legyen a felvétel eredeti indulási helyén és irányában.
   Jelölj ki egy ismert szabad cellát, majd nyomd meg a **Calculate route** gombot.
   Ha a Nav2 talál utat, szaggatott vonal látszik. A robot nem követi az utat.
4. A **Sensors off** leállítja az előnézeti ROS-folyamatokat. A mód az egész
   robotra vonatkozik, ezért a váltás más megnyitott böngészőket is érint. A lap
   bezárása vagy a demóra váltás nem állítja le a közösen használt szenzorokat.
   Az útvonal csak a kérő lapon látszik, módváltáskor törlődik.

Nincs motorvezérlő, útvonalkövető, nyers ROS-kapcsolat vagy mozgásparancs ebben
az üzemben. A Nav2 csak `ComputePathToPose` actiont kap. A Live Map és a Radar
ugyanazt az aktuális LiDAR-adatot használja. A katalógusban választott térkép nem
módosítja sem a mentett próbatérképet, sem a `/map` kiadóját.

## Helyi próba hardver nélkül

```bash
cd lidar-robot/server
npm test
# Meglévő Playwright Core és Chromium telepítéssel, npm dependency nélkül:
PLAYWRIGHT_CORE=/abszolut/ut/playwright-core node test/workspace-preview-browser.cjs
cd ../robot
PYTHONDONTWRITEBYTECODE=1 python3 -m unittest discover -s preview/tests -t .
```

A böngészőteszt átmeneti Node webszervert, tesztfiókot, SQLite adatbázist és
szimulált robotforrást indít. Fiók nélküli oldalletöltést, a térképváltást, a
radarpontokat, a szaggatott útvonalat és a leállítást ellenőrzi. Valódi Jazzy
hardveres próba és telepítés: [deploy](../deploy/README.md#35-álló-robotos-workspace-a-pi-webszerverén).
