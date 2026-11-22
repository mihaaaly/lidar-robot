# Interface — robot ↔ web szerződés

Ez a fájl a **tényleges** szerződés a ROS 2 oldal és a web UI között. Ha valamit
megváltoztatsz az egyik oldalon, itt is frissíteni kell — ez a dokumentum a
nézeteltérések helye, nem a tervek gyűjteménye.

> **Státusz-jelölés:** ✅ = implementálva és használja a kód · 🟡 = a kód előkészítve,
> de nincs mögötte implementáció · ⬜ = csak terv (még nincs kód egyik oldalon sem).
> A "hol" oszlop mindig a valós fájlra mutat.

## 1. Szállítási réteg (transport)

| Csatorna | Cím | Ki használja | Státusz |
| :-- | :-- | :-- | :-- |
| Workspace preview HTTP | `http://127.0.0.1:19190` | Node service; nem LAN-végpont | ✅ (külön telepítendő) |
| rosbridge WebSocket | `ws://<PI_IP>:9090` | régi bringup és Node-RED (`websocket-client`) | ✅ (nem kell a Workspace-hez) |
| foxglove_bridge | `ws://<PI_IP>:8765` | fejlesztői 3D diagnosztika (Foxglove Studio) | ✅ |
| Node-RED HTTP API | `http://<PI_IP>:1880/api/…` | a Node szolgáltatás (csak a térképlistához, helyi loopbacken) | ✅ (flow-ban; a Pi-n ellenőrizendő) |
| Auth + statikus UI | `http://<PI_IP>:8080` | böngésző | ✅ |

- A Workspace nem kapcsolódik sem a `:9090`-hez, sem a `:1880`-hoz.
  A böngésző csak sessionvédett same-origin HTTP-kéréseket küld, a Node service
  a `WORKSPACE_PREVIEW_ORIGIN` loopback címén továbbítja azokat.
- A preview szolgáltatás ROS-gráfja a `78`-as domainen fut, csak loopback UDP-n
  (a külön indított CLI alapértelmezett domainje `77`). A régi bringup domainje
  `10`; a `:9090`, `:1880` és `:8765` port hitelesítés nélküli (trusted LAN).

## 2. Workspace előnézeti API és ROS 2

| Végpont | Bemenet | Eredmény |
| :-- | :-- | :-- |
| `GET /api/workspace/telemetry` | opcionális `?after=N&epoch=ID` | `{configured:true,epoch,revision,mode,state,messages:[{topic,msg}]}`; unkonfigurált szervernél `{configured:false}` |
| `POST /api/workspace/mode` | `{mode}` értéke `idle`, `mapping` vagy `planning` | az elfogadott `{mode}`; az indulás állapota a telemetriában |
| `POST /api/workspace/plan` | `{"x":…,"y":…}` méter a `map` keretben | `{path:…}` (`nav_msgs/msg/Path`), csak kész tervezővel |

Az `epoch` a robot üzemmódjának adatsorozatát azonosítja; váltáskor a kliens
eldobja a régi térképet és útvonalat. A `state` értékei `idle`, `starting`,
`ready`, `error`. A telemetria szűrt ROS-üzenetei: `/scan`, `/map`,
`/odom`, `/imu/data_raw`, `/amcl_pose`, `/tf`, `/tf_static`.

A POST végpontok JSON-t és same-origint kérnek. Lejárt session: `401`; nem kész
tervező vagy műveleti ütközés: `409`; elutasított cél/útvonal: `422`; belső
forráshiba: `503`. A tervező a Nav2 `/compute_path_to_pose` actiont használja,
nem `/navigate_to_pose`-t. Nincs Workspace `/cmd_vel`, `/goal_pose` vagy
mozgás végpont. A `/keepout_mask` és `/battery_state` továbbra sem része.
Részletek és próba: [Workspace](workspace-live.md).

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

A `map_file` csak fájlnév, nem elérési út vagy letöltési URL. Az `id` a pontos
`map_name` értékéből képződik; az ismétlődő név forráshiba, az átnevezés új
azonosítót eredményez. A `lidar.map` (`localStorage`, `{ id, name, at }`) csak
böngészőoldali választás, nem jogosultság és nem robotállapot. A Workspace frissítéskor
az aktuális katalógusból oldja fel az azonosítót; hiányzó térkép helyett nem választ másikat.

## 4. Node-RED HTTP API

A flow-k (`robot/nodered/flows.json`, 20 node, 2 tab) ezt a két végpontot adják:

| Végpont | Metódus | Mit csinál |
| :-- | :-- | :-- |
| `/api/maps` | GET | `SELECT * FROM maps;` a `robot.db`-ből, nyers JSON tömb (`map_name`, `map_file`, `home_x`, `home_y`, `home_theta`, `is_active`, esetleges további oszlopok) |
| `/api/go-home` | POST | aktív térkép bázispontját lekéri, `/goal_pose`-t publikál a rosbridge-en, `system_logs`-ba ír |

```bash
curl -s http://<PI_IP>:1880/api/maps | head
```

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

A web UI bejelentkezési felülete a Node auth service-t használja. A részletes
API (`/api/auth/health`, `/register`, `/login`, `/session`, `/logout`), a
cookie-k (`lidar_session`, `lidar_auth`, `lidar_backend`) és a státuszkódok:
[`auth.md`](auth.md) és [`../server/README.md`](../server/README.md).

A frontend csak akkor vált szerver-módra, ha a `lidar_backend=1` marker cookie
megvan **és** a `/api/auth/health` válasza `{"service":"lidar-auth"}`. Ha a marker
megvan, de a health elhal, a UI hibát mutat és **nem** esik vissza demo loginra —
ez szándékos biztonsági döntés.

## 6. Hogyan ellenőrizd a szerződést

```bash
# élő topikok a Pi-n
ros2 topic list
ros2 topic echo /scan --once | head -5

# álló robotos előnézet a Pi-n (belső port)
curl --fail http://127.0.0.1:19190/telemetry
# külső API bejelentkezés nélkül: 401
curl -i http://<PI_IP>:8080/api/workspace/telemetry

# Node-RED API
curl -s http://<PI_IP>:1880/api/maps
```
