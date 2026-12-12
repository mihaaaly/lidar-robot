# Sensor Workspace — térképezés, tervezés és felügyelt célkövetés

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
3. A telepített **Route planning** alapból az aktuális helyszínt térképezi fel.
   Ha Mapping módból váltasz, a már felmért terület és a pozíció megmarad.
   Ha előtte kiválasztasz egy mentett térképet, az élő LiDAR-mintát a rendszer
   a mentett falakhoz illeszti, és innen indítja az AMCL helymeghatározást.
   Maradjon mozdulatlan a robot induláskor. Ha több hely is hasonló vagy
   a minta nem illik a térképre, nem indul el a mentett térképes tervezés.
   Ilyenkor válts élő térképre vagy próbáld jellegzetesebb helyről.
   Jelölj ki egy ismert szabad cellát, majd nyomd meg a **Calculate route** gombot.
   Ha a Nav2 talál utat, szaggatott vonal látszik. A számítás önmagában nem indít mozgást.
4. A **Sensors off** leállítja az előnézeti ROS-folyamatokat. A mód az egész
   robotra vonatkozik, ezért a váltás más megnyitott böngészőket is érint. A lap
   bezárása vagy a demóra váltás nem állítja le a közösen használt szenzorokat.
   Az útvonal csak a kérő lapon látszik, módváltáskor törlődik.

A teljes bemutató ellenőrzési pontjait a [demó menete](project/ROADMAP.md) foglalja össze.

### Felügyelt célkövetés mentett térképen

Az integrált szolgáltatás induláskor nem mozgatja a robotot. Az élő SLAM csak
előnézetet ad. A térképválasztón válaszd ki a helyszínhez tartozó mentett térképet
(az új mentések is használhatók, újraindítás nélkül). **Live Mode → Route planning
→ Live Map**. Várd meg a helymeghatározást, ellenőrizd a robot valódi helyét és
irányát. Válassz legalább 20 cm-re lévő szabad pontot bármelyik irányban, majd **Calculate
route**. Csak akadálymentes úton, elérhető fizikai áramtalanítással jelöld be a
**PHYSICAL MOTION** megerősítését és nyomd meg a **Drive to selected point** gombot.

Maradj a robot mellett, a lap legyen fókuszban. Megszakítás: **STOP ROBOT**.
A [kézi vezérlés](workspace-manual-control.md) és a célkövetés kölcsönösen kizárja
egymást. Aktív cél közben nem lehet módot vagy térképet váltani. Az életjel
lejárata 1,5 s. A mentett térképen a cél a pozíció, nem a végső tájolás.
A Nav2 a korábbi 20° helyett kb. 60°-os irányeltérésig ívben is követheti
az útvonalat. A szög a robot és az útvonalon előre kiválasztott pont iránya
közötti eltérés, nem feltétlenül a végcél szöge. Nagyobb eltérésnél először
helyben fordul, nem tolat. A célban bármely irány elfogadható, a pozíciótűrés
változatlan (a Pi-n 18 cm). Az ívhez is hagyj szabad helyet a robot körül.
Az integrált hajtás előremeneti ívben a két hajtott kerék középvonala között
mért kb. 13 cm-es nyomtávval számol. A két kerék kért sebessége a középsebesség
mínusz/plusz a szögsebesség és 0,065 m szorzata. A helyben fordulás és a kézi
vezérlés korábbi motorbeállításai nem változtak. A tényleges keréksebességet
a rendszer nem méri, ezért az ívet a fizikai roboton is ellenőrizni kell.

A parancs felső határa előremenetben 0,20 m/s, ívmenetben 0,35 rad/s, helyben forduláskor
0,50 rad/s. A Nav2 kisebb parancsait nem erősítjük fel. A 10 Hz-es szabályozó
5 rad/s² szöggyorsulási korláttal álló helyzetből is kérheti a kézi fordulás
parancsértékét. Ezek nem mért sebességek. A motorvezérlő mozgáskezdetkor és
mozgás közben másodpercenként naplózza a kért sebességet és a két normalizált
kerékparancsot. A Workspace a megszakítás kezdeményezésekor naplózza az okot.
**Megakadás elleni védelem:** folyamatos hajtáskor az odometriában legalább
2 cm előrehaladásnak vagy helyben forduláskor a kért irányban 0,05 radián
(kb. 3°) elfordulásnak kell látszania egy másodpercen belül. Ennek hiányában
a következő ellenőrzéskor a rendszer nullázza a hajtásparancsot és megszakítja
a célt, automatikus újrapróbálkozás nélkül. Érvénytelen odometriai pózzal
nem ad ki mozgásparancsot. Ez becslés, nem kerékfordulat- vagy árammérés.
A kézi vezérlésre ez a védelem nem vonatkozik. A Workspace naplójában
a `no turn progress` és a `no forward progress` jelzi a megakadást.
A `Near LiDAR returns` a 25 cm-en belüli mérések számát és a legközelebbi
távolságot mutatja legfeljebb másodpercenként. Az akadályérzékelés változatlan.

Az időkorlát az előnézeti út hossza alapján
30 másodperc plusz méterenként 20 másodperc, legfeljebb 5 perc. A nulla parancs
nem garantál azonnali fizikai megállást. A **Sensors off** nem helyettesíti a STOP-ot.

A Nav2 végállapota után ugyanazon a térképen válassz új célt, számíts útvonalat,
és külön erősítsd meg az indulást. Minden útvonal egyszer használható. Másik lapon
számított új útvonal vagy kézi vezérlés után újra kell tervezni. Ha a Nav2
nem igazolta vissza az indítást és az állapot bizonytalan, a rendszer nem enged
új mozgást. Ellenőrizd a robotot, majd álló helyzetben töltsd újra a térképet
a **Route planning** gombbal. A fizikai többirányú célba érés még nincs igazolva.

### Élő térkép mentése

A **Live Mode → Mapping → Live Map** nézetben írd be a térkép nevét, és nyomd
meg a **Save map** gombot, mielőtt módot váltasz vagy leállítod a szenzorokat.
A gomb friss SLAM-térképpel használható. A robot YAML–PGM fájlpárt ment, és
siker esetén a **View saved maps** linkkel megnyithatod a **Maps** listát.
Azonos néven nem ír felül térképet. A mentés nem állítja le a felmérést,
nem állít be bázispontot és nem változtatja meg a tervezéshez használt térképet.
Ez a funkció csak [konfigurált roboton](../deploy/README.md#webes-térképmentés)
érhető el, a statikus demóban nem.

A külön, parancssoros próbatérképhez lásd a
[felmérés, mentés és visszatöltés menetét](test-course-map.md).

## Nav2-próba lekapcsolt motortáppal

A külön engedélyezett `--stationary-navigation` profil valódi Nav2 actiont küld,
de nem indít motorvezérlőt. A vezérlő kimenete a helyi
`/workspace_stationary/velocity` diagnosztikai témára kerül, nem `/cmd_vel`-re.
A motortáp maradjon fizikailag lekapcsolva. A Pi-próba előfeltételei:
[telepítés](../deploy/README.md#nav2-próba-lekapcsolt-motortáppal).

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

## Kísérleti felügyelt célkövetés

A normál előnézet és az állópróba továbbra sem hajt. A külön profilhoz
`python3 -m preview --supervised-drive --ros-domain-id 78 --loopback-udp --serial "$SERIAL" --map-yaml "$MAP"`
indul a `robot/` könyvtárban a Pi ROS-környezetében. Csak a megadott, helyszínhez
illeszkedő térképet használja. A LiDAR-illesztés adja az AMCL kezdeti pózát.
A hagyományos előnézet, kézi szolgáltatás és motorvezérlő nem futhat mellette.
Az elkülönített motorfolyamat ugyanazt a helyi Fast DDS-profilt és 78-as domaint
használja, `src/motor_controller.py --ros-args -r /cmd_vel:=/supervised_drive`
átirányítással. Először fizikailag lekapcsolt motortáppal ellenőrizd.

**Live Mode → Route planning → Live Map → szabad pont → Calculate route**.
Ellenőrizd a robot valódi helyét, irányát és a szabad útvonalat. Csak a **PHYSICAL
MOTION** panel külön megerősítése és a **Drive to selected point** gomb küld
`drive: true` indítást. Régi kliens indítását a robot elutasítja. Egy folyamat egy
célt enged, automatikus folytatás nélkül. A megszakítás gombja **STOP ROBOT**.

A `/supervised_input` előremeneti és fordulási parancsai csak elfogadott cél
alatt jutnak tovább (legfeljebb 0,10 m/s és 0,35 rad/s parancsérték, nem mért
sebesség). Életjel nélkül 1,5 s után, illetve legfeljebb 30 s után megszakít.
A külön `--start-probe` kapcsoló nem útvonalkövetés: egy közel egyenes
előremeneti kérésre a kézi vezérlés 0,20-as parancsát adja, az első nem nulla
kéréstől számított 0,5 s után a következő ellenőrzéskor (névleg 0,1 s-on belül)
nulláz és megszakítja a célt. Fordulás helyett megszakít. A másik, ezzel nem kombinálható `--short-goal` profil csak
20–50 cm-re, előre ±20°-ban enged célt, megtartja a Nav2 kormányzását,
0,20 m/s parancsértékre korlátoz, a megközelítési lassítást 20 cm-re állítja,
és a mozgásparancs kezdetétől 2,9 s után a következő ellenőrzéskor leállít.
Ezek nem valós idejű garanciák. A kimenet nullázása nem garantál fizikai megállást: a hajtás nyílt hurkú,
a tényleges megállási út nincs mérve. A fizikai áramtalanítás legyen elérhető.
A Pi-n lekapcsolt motortáppal, adatgyűjtővel igazoltuk a 45 cm-re megadott cél
nem nulla sebességjeleit, majd életjelvesztés után a nullát és a `canceled`
állapotot.

**Sikeres fizikai próba (2026-12-12):** a fenti indításhoz a `--short-goal`
kapcsolót adtuk, a weben mentett `map-8hr5akom` térképpel. A kezelő a
Workspace-ben kijelölt egy közeli pontot, útvonalat számolt, majd külön
indította a robotot. A hajtás 2,60 s után nulla parancsot kapott, a Nav2
`Goal succeeded` eredményt adott, és a kezelő igazolta a megérkezést.
A lézeres odometria kb. 35 cm elmozdulást jelzett, nem célpontosságot.
Ez egyetlen felügyelt, közel egyenes próba; a normál szolgáltatás nem váltott
át erre a profilra. Új célhoz lekapcsolt motortáp mellett indítsd újra a
külön navigációs folyamatot és ellenőrizd újra a lokalizációt.

## Helyi próba hardver nélkül

```bash
cd lidar-robot/server
npm test
# Meglévő Playwright Core és Chromium telepítéssel, npm dependency nélkül:
PLAYWRIGHT_CORE=/abszolut/ut/playwright-core node --test \
  test/workspace-preview-browser.cjs test/workspace-navigation-browser.cjs
TEST_DRIVE=1 PLAYWRIGHT_CORE=/abszolut/ut/playwright-core node test/workspace-navigation-browser.cjs
cd ../robot
PYTHONDONTWRITEBYTECODE=1 python3 -m unittest discover -s tests
PYTHONDONTWRITEBYTECODE=1 python3 -m unittest discover -s preview/tests -t .
```

A böngészőpróbák átmeneti Node webszervert, tesztfiókot, SQLite adatbázist és
szimulált robotforrást használnak. Az előnézeti próba a bejelentkezést, a
nézetváltást, az útvonalat és a leállítást ellenőrzi. Az álló Nav2-próba a
póz- és indítási feltételeket, az életjeleket és a megszakítás kijelzését
ellenőrzi szimulált válaszokkal. Ez nem igazol valódi Nav2-megszakítást.
