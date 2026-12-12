# A működő demó feltételei

A cél egy megismételhető bemutató a valódi roboton. A kezelő a böngészőből
használja a meglévő funkciókat, a fejlesztőgépen nem kell külön szolgáltatást indítania.

## A bemutató menete

| Lépés | Mit kell látni? |
| --- | --- |
| [Indítás és belépés](../../deploy/README.md) | A Pi mozgás nélkül indul. Bejelentkezés után megnyílik a térképtár és a Workspace. |
| [Élő nézet](../workspace-live.md) | A radar a környezet változására reagál. A térképen látszik a robot helyzete, az odometria és az IMU adatai frissülnek. A mintaadat és a kapcsolat hiánya egyértelműen megkülönböztethető. |
| [Kézi vezérlés](../workspace-manual-control.md) | Felügyelet mellett mind a négy irány működik. Elengedésre és STOP-ra a robot megáll. |
| [Térképezés és mentés](../workspace-live.md#élő-térkép-mentése) | A SLAM-térkép menthető, az új név megjelenik a katalógusban, és frissítés után is kiválasztható. |
| [Útvonaltervezés](../map-selection.md) | Élő és visszatöltött térképen is ellenőrizhető a robot helyzete. Szabad célra látszik az útvonal, falra vagy ismeretlen területre nem készül terv. A robot nem mozdul. |
| Lezárás | A robot áll, a szenzorok leállíthatók, kijelentkezés után a védett oldalak újra belépést kérnek. |

**Mozgás előtt** legyen szabad a pálya és elérhető a fizikai lekapcsoló.
Először felemelt kerekekkel ellenőrizd az irányokat, a leállítást és a kapcsolatvesztést.
A **Sensors off** nem állítja meg a hajtást.

A demó akkor kész, ha a teljes folyamat újraindítás után is megismételhető ugyanazon
a telepítésen. A külön próbák eredményeit és a nyitott kérdéseket a [státusz](STATUS.md) tartalmazza.

## Külön próba: célhoz irányítás

A [felügyelt célkövetés](../workspace-live.md#felügyelt-célkövetés-mentett-térképen) külön indítható. Nagyobb fordulásnál a robot megakadhat.
Ez **nem feltétele a meglévő funkciók bemutatásának**. Fizikai próba csak ellenőrzött
helymeghatározással, megszakítható céllal, igazolt kapcsolatvesztési leállással és
egymást kizáró kézi és automatikus vezérléssel jöhet szóba. A sikert a tényleges
megállási hely alapján kell értékelni, nem pusztán a Nav2 visszajelzéséből.
