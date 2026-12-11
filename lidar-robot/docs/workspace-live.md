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

Az alapértelmezett előnézet nem indít motorvezérlőt vagy útvonalkövetőt. A Nav2
csak `ComputePathToPose` actiont kap. A Live Map és a Radar ugyanazt az aktuális
LiDAR-adatot használja. A katalógusban választott térkép nem módosítja sem a
mentett próbatérképet, sem a `/map` kiadóját.

A Workspace kézi panelje ettől külön működik: a [kézi vezérlés](workspace-manual-control.md)
csak konfigurált és elérhető adapterrel aktív. A **Sensors off** az előnézetet
állítja le, nem a hajtást; a kézi **STOP** a hajtásra vonatkozik. A két profil
közös Pi-próbája még nincs igazolva.

A próbatérképhez lásd a [felmérés, mentés és visszatöltés menetét](test-course-map.md).
Ments **Mapping** módban, a szenzorok leállítása vagy módváltás előtt.

## Nav2-próba lekapcsolt motortáppal

A külön engedélyezett `--stationary-navigation` profil valódi Nav2 actiont küld,
de nem indít motorvezérlőt. A vezérlő kimenete a helyi
`/workspace_stationary/velocity` diagnosztikai témára kerül, nem `/cmd_vel`-re.
A motortáp maradjon fizikailag lekapcsolva. A Pi-próba előfeltételei:
[telepítés](../deploy/README.md#36-nav2-próba-lekapcsolt-motortáppal).

1. **Live Mode → Route planning → Live Map**. Ellenőrizd a kezdőpontot, az
   irányt és a LiDAR-illeszkedést az aktuális Nav2-térképen. Az álló próba a
   Nav2-val közös `map → base_link` TF-et használja; elavult vagy hiányzó
   póznál nincs helyettesítő adat és nem lehet indítani.
2. Szabad pont kijelölése után kattints a **Calculate route** gombra. Ez még
   nem indít navigációt. Külön igazold, hogy a motortáp le van kapcsolva, majd
   nyomd meg a **Start stationary Nav2 test** gombot. Az **Accepted** a Nav2
   célfogadását jelenti, nem a robot mozgását.
3. Nyomd meg a panel **Stop** gombját aktív cél közben. A **Canceling** csak
   kérést jelez; **Canceled** csak a Nav2 végállapota alapján jelenik meg.
   Külön futásban ellenőrizd a kapcsolatvesztést: 1,5 másodperc életjel nélkül
   vagy legkésőbb 30 másodperc után a robotoldal megszakítást kezdeményez.
   A profil folyamatonként egy próbát enged, automatikus újrapróbálkozás nélkül.

## Helyi próba hardver nélkül

```bash
cd lidar-robot/server
npm test
# Meglévő Playwright Core és Chromium telepítéssel, npm dependency nélkül:
PLAYWRIGHT_CORE=/abszolut/ut/playwright-core node --test \
  test/workspace-preview-browser.cjs test/workspace-navigation-browser.cjs
cd ../robot
PYTHONDONTWRITEBYTECODE=1 python3 -m unittest discover -s preview/tests -t .
```

A böngészőpróbák átmeneti Node webszervert, tesztfiókot, SQLite adatbázist és
szimulált robotforrást használnak. Az előnézeti próba a bejelentkezést, a
nézetváltást, az útvonalat és a leállítást ellenőrzi. Az álló Nav2-próba a
póz- és indítási feltételeket, az életjeleket és a megszakítás kijelzését
ellenőrzi szimulált válaszokkal. Ez nem igazol valódi Nav2-megszakítást.
