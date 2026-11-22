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
| rosbridge WebSocket | `ws://<PI_IP>:9090` | web UI (`ROSLIB.Ros`), Node-RED (`websocket-client`) | ✅ |
| foxglove_bridge | `ws://<PI_IP>:8765` | fejlesztői 3D diagnosztika (Foxglove Studio) | ✅ |
| Node-RED HTTP API | `http://<PI_IP>:1880/api/…` | a Node szolgáltatás (csak a térképlistához, helyi loopbacken) | ✅ (flow-ban; a Pi-n ellenőrizendő) |
| Auth + statikus UI | `http://<PI_IP>:8080` | böngésző | ✅ |

- `ROS_DOMAIN_ID=10` — minden ROS 2 node és a bridge ezen a domainen fut.
- A frontend a hostnevet a böngésző címéből veszi, tehát a Pi IP-je nem beégetett:
  `ws://${window.location.hostname}:9090`.
- A `:9090`, `:1880` és `:8765` portok **nincsenek hitelesítve** — trusted LAN
  feltételezés. Ez tudatos, scope-on kívüli döntés (lásd `docs/auth.md`).

## 2. ROS 2 topicok

| Topic | Típus | Irány | Státusz | Hol |
| :-- | :-- | :-- | :-- | :-- |
| `/scan` | `sensor_msgs/msg/LaserScan` | robot → web | ✅ | `web/public/src/app.js` (sub), `robot/launch/robot_bringup.launch.py` (rplidar) |
| `/goal_pose` | `geometry_msgs/msg/PoseStamped` | Node-RED → Nav2 | 🟡 | `robot/nodered/flows.json` (üzenetépítés kész, Nav2 nincs) |
| `/map` | `nav_msgs/msg/OccupancyGrid` | robot → web | ⬜ | — |
| `/odom` | `nav_msgs/msg/Odometry` | robot → web | ⬜ | — |
| `/keepout_mask` | `nav_msgs/msg/OccupancyGrid` | web → Nav2 | ⬜ | — |
| `/battery_state` | `sensor_msgs/msg/BatteryState` | robot → web | ⬜ | — |

A `⬜` sorok típusai a `README.md` 5.1 szakaszából származó **terv**, nem
implementált viselkedés. Amíg nincs kód, addig ne hivatkozz rájuk úgy, mintha lenne.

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

# rosbridge elérhető-e (böngésző konzolból is)
curl -s -i -N -H "Connection: Upgrade" -H "Upgrade: websocket" \
  -H "Sec-WebSocket-Version: 13" -H "Sec-WebSocket-Key: x3JJHMbDL1EzLkh9GBhXDw==" \
  http://<PI_IP>:9090/ | head -3

# Node-RED API
curl -s http://<PI_IP>:1880/api/maps
```
