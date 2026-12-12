# Architecture — LiDAR robot (on-board edge)

Minden fut a Raspberry Pi 5-ön; a kliens (laptop/tablet/telefon) csak böngészőt futtat.
Ez a dokumentum a **tényleges** processzeket, portokat és adatfolyamokat írja le, és
külön jelöli, ami még csak terv.

## 1. Rétegek és processzek

```text
Böngésző
  └─ :8080  lidar-auth.service (Node; session + auth.db, web/public)
       ├─ /api/workspace/{telemetry,mode,plan} → 127.0.0.1:19190  lidar-workspace-preview
       │                                        └─ ROS 2 · domain 78 · álló robotos módok
       ├─ /api/workspace/manual-control → privát Unix socket → ROS 2 · domain 101
       └─ /api/maps → 127.0.0.1:1880  Node-RED → robot.db

Külön, régi bringup (nem fut a preview-val együtt)
  └─ ROS 2 · domain 10 → rosbridge :9090 (Node-RED), Foxglove :8765
```

| Process | systemd unit | Port | Kiindulási fájl |
| :-- | :-- | :-- | :-- |
| ROS 2 bringup (rplidar + bridge-ek) | `robot-bringup.service` | 9090, 8765 | `robot/launch/robot_bringup.launch.py` |
| Node-RED | `nodered.service` | 1880 | `robot/nodered/flows.json` |
| Auth + statikus kiszolgáló | `lidar-auth.service` | 8080 (Pi), 8787 (lokális) | `server/server.js` |
| Álló robotos előnézet | `lidar-workspace-preview.service` | 19190 (csak loopback) | `robot/preview/` |
| Kézi vezérlés és motor | `lidar-manual-control.service` + `lidar-motor-controller.service` | privát Unix socket, helyi ROS-domain | `robot/manual_control.py` és `robot/src/motor_controller.py` |
| Statikus demo (fallback) | `webui.service` | 8080 | `python3 -m http.server` — **nem futhat** a `lidar-auth` mellett |
| Nginx (opcionális) | `nginx.service` | 80 | reverse proxy → `127.0.0.1:8787`, **soha** nem szolgálja ki közvetlenül a `web/public`-ot |

## 2. Adatfolyamok

1. **Bejelentkezés:** böngésző → `POST /api/auth/login` (JSON, same-origin) → scrypt
   ellenőrzés → session sor a `auth.db`-ben (csak a token SHA-256 hash-e) → HttpOnly
   `lidar_session` + olvasható `lidar_auth` hint cookie.
2. **Oldalkiszolgálás:** böngésző → `GET /` → a Node service ellenőrzi a sessiont;
   érvénytelen → `302 /auth.html#/auth`. A statikus fájlok ugyanebből a processzből
   jönnek, ezért a kapu nem kerülhető meg egy másik porton.
3. **Élő Workspace:** `workspace.html` → sessionvédett same-origin
   `/api/workspace/telemetry` → Node → loopback előnézeti szolgáltatás (`:19190`)
   → helyi ROS 2 domain (`78` a szolgáltatásban). A radar és a térkép közös élő adatot használ;
   ha az előnézet nem érhető el, nincs demóadatra visszaváltás.
4. **Térképkatalógus:** térképválasztó és Workspace → same-origin `GET /api/maps`
   → Node session-ellenőrzés → Node-RED `GET /api/maps` a beállított loopback
   originen → `SELECT * FROM maps;`. A Node csak a név, fájlnév, bázispont és
   névből képzett azonosító mezőket adja vissza. A böngésző nem éri el közvetlenül
   a `:1880`-as portot. A kapcsolatot helyi próbaszerverrel ellenőriztük; a Pi-n
   a valódi soralak, névegyediség és loopback-elérés még ellenőrizendő.
5. **Álló robotos útvonaltervezés:** a Workspace a mentett térképen egy
   `ComputePathToPose` kérés eredményét mutatja. Az élő SLAM és a mentett térképes
   tervező nem fut egyszerre. Az alap előnézet nem indít útvonalkövetést, és
   nem használja a régi Node-RED `POST /api/go-home`-ot. A külön álló próba
   `NavigateToPose` actiont használ ugyanazon a térképen és TF-en, motorvezérlő
   nélkül, diagnosztikai sebességkimenettel. Lásd [Workspace](workspace-live.md).
6. **Kézi vezérlés:** a kézi panel → sessionvédett, same-origin
   `/api/workspace/manual-control` → privát Unix socket → ROS-illesztő →
   `/cmd_vel` a `101`-es helyi domainen. Az illesztő életjel hiányában maga küld
   nullát. Lásd [Kézi vezérlés](workspace-manual-control.md).

## 3. Tárolás

| DB | Tulajdonos | Táblák | Megjegyzés |
| :-- | :-- | :-- | :-- |
| `server/data/auth.db` | Node auth service | `users`, `sessions` | STRICT táblák, `PRAGMA user_version = 1` séma-kapu, WAL, 0600 fájl / 0700 könyvtár |
| `robot/data/robot.db` | Node-RED és Workspace preview | `maps(map_name, map_file, home_x, home_y, home_theta, is_active)`, `system_logs(level, source, message)` | A Workspace mentés inaktív térképet ír; a katalógus a Node-RED-en át olvassa. A YAML–PGM párok a `robot/data/saved-maps/` könyvtárba kerülnek. |

Mindkettő `.gitignore`-olt (`**/data/*.db*`); a `-wal`/`-shm` fájlok hiánya normális.

## 4. Mi van kész, mi nincs

A megvalósított elemeket, a valódi roboton ellenőrzött próbákat és a nyitott
feltételeket a [projektstátusz](project/STATUS.md) külön kezeli. Az ütemezés és
az elfogadási feltételek a [roadmapben](project/ROADMAP.md) vannak.

## 5. Ismert korlátok (tudatos döntések)

- Nincs TLS: trusted LAN. HTTPS-hez Nginx reverse proxy + `COOKIE_SECURE=1` kell.
- A `:9090`, `:1880`, `:8765` portok hitelesítés nélkül futnak.
- A statikus demo mód (böngésző-oldali guard) **nem** biztonsági kontroll.
- Egy session-legfeljebb 10 párhuzamos bejelentkezés/felhasználó, abszolút lejárattal.
