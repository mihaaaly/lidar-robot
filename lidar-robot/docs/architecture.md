# A robot felépítése

A böngésző csak a Pi Node.js kiszolgálójával kommunikál. A [folyamatábra](../../README.md#how-the-services-connect)
a kapcsolatok áttekintését, az [interfészleírás](interface.md) az üzeneteket és a hibakódokat mutatja.

## Az integrált Pi-profil

| Szolgáltatás | Feladat |
| --- | --- |
| `lidar-auth.service` | Kiszolgálja a felületet a 8080-as porton, ellenőrzi a munkamenetet és továbbítja a kéréseket. |
| `nodered.service` | A Node helyben, a 1880-as porton olvassa a térképkatalógust. A Workspace nem használja a régi Go Home folyamatot. |
| `lidar-workspace-preview.service` | A 19190-es helyi porton adja a telemetriát. A 78-as ROS 2 tartományban térképez, ment és útvonalat számol. |
| `lidar-motor-controller.service` | A Workspace közös `/supervised_drive` kimenetét fogadja. Saját leállítási időkorlátja is van. |

Az [integrált indítás](../deploy/README.md) után a robot nem mozog. A tervező
élő SLAM-térképet vagy mentett térképet használ, a kettő nem adja ki egyszerre
a `/map` témát. Az útvonal kiszámítása nem indít mozgást. A Workspace a privát
socketen érkező [kézi vezérlést](workspace-manual-control.md) és a mentett térképen
külön indított [célkövetést](workspace-live.md#felügyelt-célkövetés-mentett-térképen)
egymást kizárva kezeli. A **Sensors off** nem helyettesíti a **STOP** gombot.

## Mit kell menteni?

- **Fiókok:** az `AUTH_DB_PATH` szerinti SQLite-adatbázis. Helyben alapból
  `server/data/auth.db`, a Pi mintabeállításával `robot/data/auth.db`. Használd az [admin CLI-t](../server/README.md#admin-cli).
- **Térképek:** a Node-RED és az előnézet ugyanazt a `robot/data/robot.db` fájlt
  használja. A katalógust és a `robot/data/saved-maps/` YAML–PGM fájlpárjait együtt mentsd.
  Szimbolikus link esetén a célfájlra is szükség van.
- **Beállítások:** a Pi saját ROS-konfigurációja és az `/etc/lidar-auth.env` nem állítható vissza pusztán a repóból.

## Hálózati határok

A Node alapból HTTP-t használ. Az opcionális HTTPS-proxy a Node-hoz továbbítson,
ne a statikus fájlokat szolgálja ki. A Node-RED és a külön diagnosztikai profil
rosbridge és Foxglove portjait nem védi a webes belépés. Csak megbízható hálózaton használd őket.
