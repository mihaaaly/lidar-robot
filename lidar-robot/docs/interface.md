# Robot és webes felület – interfészek

A böngésző a Node szolgáltatáson keresztül éri el a robotot. A végpontok és
az üzenetformátumok változásakor frissítsd ezt a leírást.

## 1. Szállítási réteg (transport)

| Csatorna | Cím | Ki használja | Státusz |
| :-- | :-- | :-- | :-- |
| Workspace preview HTTP | `http://127.0.0.1:19190` | Node service; nem LAN-végpont | ✅ (külön telepítendő) |
| Kézi vezérlés | `MANUAL_CONTROL_SOCKET` (Unix socket) | Node service → helyi robotillesztő | ✅ (külön telepítendő) |
| rosbridge WebSocket | `ws://<PI_IP>:9090` | régi bringup és Node-RED (`websocket-client`) | ✅ (nem kell a Workspace-hez) |
| foxglove_bridge | `ws://<PI_IP>:8765` | fejlesztői 3D diagnosztika (Foxglove Studio) | ✅ |
| Node-RED HTTP API | `http://<PI_IP>:1880/api/…` | a Node szolgáltatás (csak a térképlistához, helyi loopbacken) | ✅ (flow-ban; a Pi-n ellenőrizendő) |
| Auth + statikus UI | `http://<PI_IP>:8080` | böngésző | ✅ |

- A Workspace nem kapcsolódik sem a `:9090`-hez, sem a `:1880`-hoz.
  A böngésző a saját originjén, sessionnel éri el a Node service-t. Az előnézetet
  a Node a `WORKSPACE_PREVIEW_ORIGIN` loopback címén, a kézi vezérlést külön
  Unix socketen éri el.
- A preview szolgáltatás ROS-gráfja a `78`-as domainen fut, csak loopback UDP-n
  (a külön indított CLI alapértelmezett domainje `77`). A régi bringup domainje
  `10`; a `:9090`, `:1880` és `:8765` port hitelesítés nélküli (trusted LAN).

## 2. Workspace előnézeti API és ROS 2

| Végpont | Bemenet | Eredmény |
| :-- | :-- | :-- |
| `GET /api/workspace/telemetry` | opcionális `?after=N&epoch=ID` | `{configured:true,epoch,revision,mode,state,messages:[{topic,msg}]}`; unkonfigurált szervernél `{configured:false}` |
| `POST /api/workspace/mode` | `mode`: `idle`, `mapping` vagy `planning`; tervezésnél opcionális `mapId` | az elfogadott `{mode}`; az indulás állapota a telemetriában |
| `POST /api/workspace/plan` | `{"x":…,"y":…}` méter a `map` keretben | `{path:…}` (`nav_msgs/msg/Path`), csak kész tervezővel |

Az `epoch` a robot üzemmódjának adatsorozatát azonosítja; váltáskor a kliens
eldobja a régi térképet és útvonalat. A `state` értékei `idle`, `starting`,
`ready`, `error`. A telemetria szűrt ROS-üzenetei: `/scan`, `/map`,
`/odom`, `/imu/data_raw`, `/amcl_pose`, `/tf`, `/tf_static`.

A POST végpontok JSON-t és same-origint kérnek. Lejárt session: `401`; nem kész
tervező vagy műveleti ütközés: `409`; elutasított cél/útvonal: `422`; belső
forráshiba: `503`. A tervező a Nav2 `/compute_path_to_pose` actiont használja,
nem `/navigate_to_pose`-t. Az előnézet nem küld `/cmd_vel` vagy `/goal_pose`
üzenetet. A `/keepout_mask` és `/battery_state` továbbra sem része.
Részletek és próba: [Workspace](workspace-live.md).

A külön `GET` / `POST /api/workspace/manual-control` végpont érvényes sessiont
igényel. A POST pontosan egyező Origin fejlécet és legfeljebb 256 bájtos JSON-t
fogad. Az integrált Workspace a privát socketen fogadja a kézi parancsokat,
és a 78-as domainen kizárólagos kiadóként kezeli a `/supervised_drive` kimenetet.
A kézi `stop` kérés az aktív célt is megszakítja. Részletek: [Kézi vezérlés](workspace-manual-control.md).

### Felügyelt célkövetés mentett térképen

Az integrált profilban (`WORKSPACE_SHARED_DRIVE=1`) a telemetria `navigation`
mezője az alábbi állópróbához képest `drive:true` jelzést is ad. A `/plan`
válaszában a `path.ticket` az adott térképhez és célhoz tartozó egyszeri jegy.
A `/api/workspace/navigation` indításhoz ezt és a `drive:true` megerősítést
is küldeni kell. A `keepalive`, a `stop` és az állapotok alakja azonos az
állópróbáéval. A kézi vezérlés lefoglalása érvényteleníti a korábbi útvonalat.

### Opcionális, motortáp nélküli Nav2-próba

- A `--stationary-navigation` profil telemetriája `navigation` mezőt ad:
  `{state,ticket,mapRevision,pose}`. A `mapRevision` az aktuális térkép revíziója
  (`0`: nincs térkép); a `pose` a `map → base_link` TF-ből számolt `{x,y,yaw}`
  méterben és radiánban, vagy `null`, ha nincs friss póz.
- `POST /api/workspace/navigation`: hitelesített, azonos origin, nincs query.
  Pontos JSON-alakok: `{op:"start",ticket,owner,epoch,mapRevision,x,y}`,
  `{op:"keepalive",ticket,owner}`, `{op:"stop",ticket}`. A `ticket` és `owner`
  32, az `epoch` 16 kisbetűs hexadecimális karakter. A válasz `{state}`. Az
  indítás feltétele a friss póz, az aktuális térkép és a szabad célcella.
  Ha `MANUAL_CONTROL_SOCKET` be van állítva, a Node nem továbbítja a kérést
  (`409 navigation_disabled`).
- Állapotok: `unavailable`, `ready`, `submitting`, `accepted`, `canceling`,
  `canceled`, `succeeded`, `failed`, `stopped`. Csak a Nav2 végállapota igazol
  `canceled` megszakítást; `stopped` esetén nincs elfogadott cél. Aktív cél
  közben a külön tervezőkérés és a módváltás `409`.
- A Node ugyanazt a loopback előnézetet hívja. A robotoldal nem fogad
  sebességparancsot, és a diagnosztikai kimenetet nem továbbítja a hajtásnak.
  Az alapértelmezett előnézetben nincs ilyen telemetriamező és Action-indítás.

## 3. Térkép adatszerkezet

A Node szolgáltatás normalizált `GET /api/maps` válasza `{ "maps": [...] }`.
Egy bejegyzés alakja:

```json
{
  "id": "catalog-<a név SHA-256 hash-e>",
  "map_name": "labda",
  "map_file": "labda.yaml",
  "home_pose": { "x": 0.0, "y": 0.0, "theta": 0.0 }
}
```

A `home_pose` értéke `null`, ha nincs bázispont. A `map_file` csak fájlnév,
nem elérési út vagy letöltési URL. Az `id` a pontos
`map_name` értékéből képződik; az ismétlődő név forráshiba, az átnevezés új
azonosítót eredményez. A `lidar.map` (`localStorage`, `{ v: 2, id, name, at }`) csak
böngészőoldali választás, nem jogosultság és nem robotállapot. A Workspace frissítéskor
az aktuális katalógusból oldja fel az azonosítót; hiányzó térkép helyett nem választ másikat.

A `POST /api/workspace/mode` tervezésnél `{mode:"planning"}` (élő SLAM)
vagy `{mode:"planning",mapId:"catalog-…"}` (mentett térkép) alakot fogad.
A robot a saját katalógusában oldja fel az azonosítót, nem fogad fájlnevet.
A telepített profilban a telemetria `planningMapId` értéke élő tervezéskor
`null`, mentett térképnél az azonosító. A módváltás aszinkron: a sikeres
HTTP-válasz még nem jelent sikeres lokalizációt.

## 4. Node-RED HTTP API

A `robot/nodered/flows.json` végpontjai közül a Workspace csak a térképlistát használja, a Node szerveren keresztül.

| Végpont | Metódus | Mit csinál |
| :-- | :-- | :-- |
| `/api/maps` | GET | `SELECT * FROM maps;` a `robot.db`-ből, nyers JSON tömb (`map_name`, `map_file`, `home_x`, `home_y`, `home_theta`, `is_active`, esetleges további oszlopok) |
| `/api/go-home` | POST | aktív térkép bázispontját lekéri, `/goal_pose`-t publikál a rosbridge-en, `system_logs`-ba ír |

Korlát: a Node-RED `http in` node-oknak **nincs** auth-juk és nincs origin-ellenőrzésük,
ezért ezeket csak a helyi hálózatról szabad elérni. A böngésző nem hívja őket közvetlenül.

## 5. Node térképkatalógus és Auth / session API

A böngésző a saját originjén hívja a Node `GET /api/maps` végpontját. A Node
érvényes HttpOnly session után olvassa a Node-RED listáját a `MAPS_UPSTREAM_ORIGIN`
beállítás szerinti loopback originen, és csak a 3. szakasz mezőit adja vissza.
`200` az üres lista is; `401` az érvénytelen vagy lejárt session; `503` a hiányzó
beállítás, a forráshiba vagy a hibás adat. Nincs átirányítás-követés, robotparancs
vagy fájlkiszolgálás. A Pi-n a tényleges soralak, az egyedi nevek és a helyi
elérhetőség még ellenőrizendők. A helyi próba leírása: [server/README.md](../server/README.md).

A sessionvédett `POST /api/workspace/save-map` csak `{name,epoch}` alakú
JSON-t fogad. A preview a megadott Mapping munkamenet legfrissebb SLAM-rácsát
menti. A `200 {map}` válasz előtt a Node ellenőrzi a katalógusban az új sort.
`409`: foglalt név; `422`: nincs menthető aktuális térkép; `503`: a mentés nem
igazolható. A mentés nem változtat aktív térképet vagy ROS-módot.

A web UI bejelentkezési felülete a Node auth service-t használja. A részletes
API (`/api/auth/health`, `/register`, `/login`, `/session`, `/logout`), a
cookie-k (`lidar_session`, `lidar_auth`, `lidar_backend`) és a státuszkódok:
[`auth.md`](auth.md) és [`../server/README.md`](../server/README.md).

A szerveres módot a Node által kiszolgált HTML `lidar-served-by` metaeleme
jelöli. Az auth API hibája esetén a felület **nem** esik vissza demó loginra.
A statikus demó nem hív auth vagy robot API-t.

## Ellenőrzés a Pi-n

A [szolgáltatások ellenőrzése](../deploy/README.md#ha-valamelyik-funkció-nem-elérhető)
után a webes végpontot is próbáld ki. Bejelentkezés nélkül a válasz `401`:

```bash
curl -i http://127.0.0.1:8080/api/workspace/telemetry
```
