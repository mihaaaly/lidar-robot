# Deploy és indítás a Raspberry-n

## A telepített pi5-ros használata

Bekapcsolás után ugyanarról a megbízható hálózatról nyisd meg a
[webfelületet](http://pi5-ros.local:8080/), majd jelentkezz be. A Workspace-ben
kapcsold be a **Live Mode**-ot. A **Manual Control** panelen várd meg a **Ready**
jelzést. A **Mapping** indítja a LiDAR-t és a SLAM-ot, a **Sensors off** leállítja
őket. A rendszer bekapcsoláskor szándékosan `idle`, nem indul mozgás.
A **Route planning** alapból az aktuális SLAM-térképpel számol. A térképválasztón
kijelölt mentett pályán a LiDAR-mérésből becsli az AMCL kezdőpózt. Nincs
automatikus útvonalkövetés. A közös akkumulátor a LiDAR-t is táplálja.

A pi5-ros integrált profilja **a lentebbi különálló próbák helyett** a
`lidar-auth.service.d/workspace.conf` kiegészítést használja. Az auth indítja
az előnézetet (ROS 78), a Node-RED-et és a kézi adaptert (ROS 101), az adapter
pedig a motorvezérlőt. Mindkét ROS-domain a Fast DDS helyi UDP-profilját
használja, hogy az SSH-kijelentkezés ne törölje a kommunikációhoz szükséges
erőforrásokat. A `--live-planning` profilhoz python3-numpy szükséges. A régi `robot-bringup` maradjon letiltva. A Pi-n a
`robot/data/robot.db` szimbolikus link a Node-RED meglévő
`/home/admin/lidar-robot/robot/data/robot.db` fájljára; mentéskor ezt is mentsd.

Frissítés csak mentés után, fizikailag lekapcsolt motortáppal: az `admin`
felhasználó egy külön előkészített kiadási könyvtárból futtathatja a
`bash deploy/activate-workspace.sh --motor-power-off` parancsot. Ez a már
konfigurált pi5-ros gépre készült, nem üres rendszerre. A `curl` az indulás
alatt ismételhet. Ellenőrizd a kézi **Ready** jelzést is; a működő weboldal
önmagában nem igazolja a motorvezérlő indulását.

Minden parancsot abból a mappából futtass, ahol a `robot/`, `web/`, `deploy/`,
`server/` mappák vannak, vagyis:

    cd /home/admin/lidar-robot/lidar-robot

Előfeltételek (egyszer kell telepíteni):
- ROS 2 (Humble vagy Jazzy) + `rplidar_ros`, `rosbridge_server` (rosbridge_suite), `foxglove_bridge`
- Node-RED + `node-red-contrib-sqlitedb` bővítmény
- Node.js **>= 22.16** az auth service-hez (NodeSource Node 22 LTS)
- Python 3 (a statikus demóhoz vagy a Jazzy álló robotos előnézethez)

---

## 1. Web UI — két mód

A web UI kétféleképpen szolgálható ki. **Egyszerre soha ne fusson a kettő**: a
`lidar-auth.service` `Conflicts=webui.service`-t tartalmaz, de a portot is
ütköztetnék.

| Mód | Service | Port | Login |
| :--- | :--- | :--- | :--- |
| **Auth service (ajánlott)** | `lidar-auth.service` (Node) | 8080 | valódi szerveroldali session, SQLite, scrypt |
| Statikus demó (fallback) | `webui.service` (python) | 8080 | kliensoldali demó login, nincs API |

A backend részletei: [`../server/README.md`](../server/README.md).

### 1.1. Auth service telepítése (ajánlott)

**1. Node 22 LTS (>= 22.16):**

    curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
    sudo apt-get install -y nodejs
    node --version    # >= 22.16.0

> A Node-RED szintén Node-ot használ. A NodeSource Node 22 LTS-sel a Node-RED
> 4.x-nek működnie kell. Ha a meglévő Node-RED verzió nem támogatja a Node 22-t,
> előbb frissítsd a Node-RED-et, vagy használj külön Node-ot a service-hez. A
> service induláskor ellenőrzi a verziót, és érthető hibával leáll, ha túl régi.

**2. Env fájl:**

    sudo install -m 640 -o root -g admin deploy/lidar-auth.env.example /etc/lidar-auth.env
    sudo editor /etc/lidar-auth.env

- **Hagyd üresen a `PUBLIC_ORIGIN`-t**, ha az IP DHCP-vel változhat: ilyenkor a
  `Host` headerből deriváljuk az origint (ez a Pi-n bevált beállítás). Csak fix
  címnél írd be pontosan (séma + host + port), pl. `http://192.168.1.22:8080`.
- A Pi-n `ALLOW_REGISTRATION=0` ajánlott; a fiókot admin CLI-vel hozd létre.
  Ha demóhoz/teszthez a böngészőből is akarsz regisztrálni, állítsd `1`-re és
  indítsd újra a service-t (`EnvironmentFile` csak induláskor olvasódik).
  Ilyenkor a `#/auth/register` űrlap működik, a szerver `201`-et ad és azonnal
  létrehozza a sessiont; a limit regisztrációra 10/IP/óra.
- A `PUBLIC_ORIGIN`-nek **pontosan** egyeznie kell a böngésző címsorában látható
  originnal (séma + host + port), különben a POST-ok `403 forbidden_origin`-t
  kapnak.

A hardveres kézi vezérlés automatikus indításához lásd a [Kézi vezérlés](#kézi-vezérlés)
szakaszt. Hardver nélkül a weboldal továbbra is működik, a kézi panel nem lesz elérhető.

**3. DB könyvtár (a service indulása előtt):**

    sudo install -d -m 700 -o admin -g admin \
      /home/admin/lidar-robot/lidar-robot/robot/data

> A Node-RED `robot.db`-je is ebben a mappában van; ellenőrizd a tulajdonost.
> A systemd `ReadWritePaths` csak ezt a mappát engedi írni.

**4. Service:**

    sudo cp deploy/systemd/lidar-auth.service /etc/systemd/system/
    sudo systemctl daemon-reload
    sudo systemctl disable --now webui.service     # a statikus demo le
    sudo systemctl enable --now lidar-auth.service
    sudo systemctl status lidar-auth.service
    sudo journalctl -u lidar-auth.service -f

> A `ProtectHome=read-only` + `ReadWritePaths` kombináció a Pi-n (2026-11-12)
> mérve működik: a statikus kiszolgálás és a `robot/data/auth.db` írása is
> rendben van. Ha egy másik rendszeren a DB mégis írhatatlan lenne, a
> `ProtectHome` sor elhagyható a unitból. A `--disable-warning=ExperimentalWarning`
> csak a journal zaját csökkenti.

**5. CLI wrapper és az első fiók:**

    sudo install -m 755 deploy/lidar-auth-users.sh /usr/local/bin/lidar-auth-users

    read -rsp "Password: " PW; echo
    printf '%s' "$PW" | sudo -u admin /usr/local/bin/lidar-auth-users add \
      --email alex@example.com --name "Alex Morgan" --password-stdin
    unset PW

> A wrapper betölti a `/etc/lidar-auth.env`-et, így a CLI ugyanazt a DB-t
> használja, mint a service. A fájl `0640 root:admin`, ezért `sudo -u admin`
> olvasni tudja.

**6. Böngésző:** `http://<pi-ip>:8080/auth.html#/auth`

### 1.2. Statikus demó (fallback)

Ha nincs Node 22, vagy csak a design demót akarod megmutatni:

    sudo systemctl disable --now lidar-auth.service
    sudo cp deploy/systemd/webui.service /etc/systemd/system/webui.service
    sudo systemctl daemon-reload
    sudo systemctl enable --now webui.service

A web UI ezután folyamatosan fut és újraindítás után is elindul:

    http://<raspberry-ip>:8080

Ellenőrzés / log:

    sudo systemctl status webui.service
    sudo journalctl -u webui.service -f

Megjegyzés: ha a felhasználóneved nem `admin`, írd át a service fájlban a
`User=admin` sort. A portot is átírhatod (alapértelmezett: 8080).

> A statikus demóban nincs `lidar_backend` marker, ezért a frontend a
> kliensoldali demó loginra esik vissza. A demó session **nem** biztonsági
> kontroll.

---

## Kézi vezérlés

A két kísérő unit telepítése után a `lidar-auth.service` automatikusan indítja
az illesztőt és a motorvezérlőt; a két kísérő unitot nem kell külön engedélyezni.
A böngésző meglévő Demo módja változatlan; a **Manual Control** Live módban
lesz kész, amint az illesztő felderítette a motorvezérlőt.

**Telepítés előtt:** kapcsold le a motortápot. Jazzy és működő GPIO-hozzáférés
szükséges az `admin` felhasználónak. Ne fusson más GPIO-motorvezérlő, például
a motoros node-ot is indító régi bringup. Ha a Pi munkapéldányában a
`robot/src/motor_controller.py` eddig nem volt verziókövetett, új checkout előtt
mentsd el, és hasonlítsd össze a repó változatával. Ne indíts rosbridge-et,
Node-RED ROS-kapcsolatot vagy egyéb publikálót a helyi 101-es ROS-domainen.
Az auth weboldalt csak HTTPS-en, SSH-alagúton vagy elkülönített, megbízható
hálózaton tedd elérhetővé.

A belső `lidar-robot/` könyvtárból, a frissített checkouton:

```bash
sudo install -m 0644 deploy/systemd/lidar-auth.service \
    deploy/systemd/lidar-manual-control.service deploy/systemd/lidar-motor-controller.service \
    /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable lidar-auth.service
sudo systemctl restart lidar-auth.service
systemctl is-active lidar-auth.service lidar-manual-control.service lidar-motor-controller.service
```

A web unit a `/run/lidar-manual-control/control.sock` privát socketet használja;
egy korábban felvett üres `MANUAL_CONTROL_SOCKET` sor az env fájlban felülírná
ezt, ezért töröld azt a sort. Készenléti próba: jelentkezz be a Workspace-be,
válts Live módra, és ellenőrizd a **Ready** állapotot. Első mozgáspróbát csak
stabilan felemelt kerekekkel végezz. A motor tápja lekapcsolható legyen akkor is,
ha a webes STOP nem érkezik célba.

## 2. Node-RED (go-home + SQLite)

    sudo systemctl enable --now nodered

Böngészőben nyisd meg a Node-RED editort, és importáld a flow-kat:

    http://<raspberry-ip>:1880  ->  Menü -> Import -> robot/nodered/flows.json -> Deploy

A flow SQLite adatbázist használ ezen az úton:

    /home/admin/lidar-robot/lidar-robot/robot/data/robot.db

Ha az adatbázis még nem létezik, hozd létre a táblákat egyszer:

    sqlite3 /home/admin/lidar-robot/lidar-robot/robot/data/robot.db \
      "CREATE TABLE IF NOT EXISTS maps (map_name TEXT, map_file TEXT, home_x REAL, home_y REAL, home_theta REAL, is_active INTEGER); \
       CREATE TABLE IF NOT EXISTS system_logs (level TEXT, source TEXT, message TEXT);"

---

## 3. ROS 2 bringup (LiDAR + rosbridge + foxglove)

Automatikus (boot utáni) indítás:

    sudo cp deploy/systemd/robot-bringup.service /etc/systemd/system/robot-bringup.service
    sudo systemctl daemon-reload
    sudo systemctl enable --now robot-bringup.service

Fontos: a robot-bringup.service-ben állítsd a ROS disztrót a sajátodra
(humble vagy jazzy). Ha a rplidar_ros / foxglove_bridge-t forrásból építetted,
a workspace `install/setup.bash`-ját is be kell source-olni az ExecStart sorban.
A LiDAR soros portjához add a felhasználót a dialout csoporthoz:

    sudo usermod -aG dialout admin

Manuális indítás:

    source /opt/ros/humble/setup.bash     # vagy jazzy
    ros2 launch /home/admin/lidar-robot/lidar-robot/robot/launch/robot_bringup.launch.py

Ellenőrzés:

    ros2 topic list          # /scan latszania kell
    ros2 topic echo /scan --once

---

## 3.5. Álló robotos Workspace a Pi webszerverén

Ehhez a próbához a motortáp maradjon fizikailag lekapcsolva. A preview unit
ütközést jelöl a `robot-bringup.service` és a `lidar-robot.service` unitokkal;
a saját kézi vezérlő unitokat és a kézzel indított ROS-folyamatokat ez nem tiltja
le. Ha a `lidar-auth.service` a kézi adapterre mutató `Wants=` függőséggel van
telepítve, az újraindítása elindíthatja a kézi vezérlő unitokat is. Ilyen
telepítésen ne kövesd változtatás nélkül ezt a próbamenetet: előbb külön
ellenőrizni kell, hogy a kézi adapter és a motorvezérlő nem indul el a próba
alatt. A preview nem indít rosbridge-et, Foxglove-ot, motorvezérlőt vagy
útvonalkövetőt.

1. Mentés után együtt telepítsd az új `web/public/` és `server/` kódot, valamint
   a `robot/preview/` modult. **Ne másold át és ne cseréld le** a futó SQLite
   adatbázist, a `/etc/lidar-auth.env`-et vagy a Pi meglévő ROS-konfigurációját.
2. A unit a Pi Jazzy és `rf2o` overlay telepítésére, valamint a `robot/config/`
   alatt lévő `ekf.yaml`, `mapper_params_online_async.yaml`, `nav2_params.yaml`
   fájlokra és a `robot/src/mpu6050_node.py`-ra épít. Ellenőrizd a unitban a
   `/dev/serial/by-id/…` útvonalat. A mentett térkép YAML és a hozzá tartozó PGM
   kerüljön külön `robot/maps/stationary-preview/` mappába, egymás mellé;
   a YAML legyen `map.yaml`, és az `image` mező relatív fájlnevet adjon meg.
3. Indítsd az előnézetet kézzel (a unit nincs automatikus indulásra felvéve):

   ```bash
   sudo install -m 644 deploy/systemd/lidar-workspace-preview.service /etc/systemd/system/
   sudo systemctl daemon-reload
   sudo systemctl start lidar-workspace-preview.service
   curl --fail --retry 5 --retry-connrefused http://127.0.0.1:19190/telemetry
   ```

   A preview kezdetben `idle`. A `19190` csak loopbacken figyel; nem kell és
   nem szabad LAN-ra kitenni. A unit `--ros-domain-id 78` kapcsolója külön,
   helyi ROS 2 domaint választ. A `--loopback-udp` a csomagban lévő
   `robot/preview/fastdds-loopback.xml` profilt állítja be: a ROS-forgalom csak
   a `127.0.0.1` címen megy, és nem függ a bejelentkezés végén törölhető Fast DDS
   megosztott memóriától. A `python3 -m preview` alapértelmezett domainje `77`.
4. Add hozzá a **meglévő** `/etc/lidar-auth.env`-hez a
   `WORKSPACE_PREVIEW_ORIGIN=http://127.0.0.1:19190` sort. Ha a Node-RED
   térképkatalógusa elérhető ugyanazon a gépen a `1880`-as porton, a katalógushoz
   külön a `MAPS_UPSTREAM_ORIGIN=http://127.0.0.1:1880` beállítás kell. Ez nem
   tölti be a kiválasztott térképet a ROS-ba. Az indítási feltételek fenti
   ellenőrzése után futtasd:

   ```bash
   sudo systemctl restart lidar-auth.service
   ```

   A meglévő webcímen és fiókkal ellenőrizd a
   [Mapping / Radar / Route planning folyamatot](../docs/workspace-live.md#használat).
   A próba után kattints a **Sensors off** gombra, és ellenőrizd a preview
   unit naplóját: `journalctl -u lidar-workspace-preview.service -n 80`.
   Ha nem indul el egy mód, a naplóban a hiányzó ROS-témák mellett látszik,
   hány kiadót észlelt az előnézet. A ROS végrehajtószál váratlan hibája
   külön naplóbejegyzést kap.

### Webes térképmentés

A unit a `--save-maps-dir data/saved-maps` könyvtárba menti a YAML–PGM párokat,
és a `--maps-db data/robot.db` adatbázisba írja a bejegyzéseket. A két beállítás együtt
kapcsolja be a mentést; saját telepítésnél a könyvtárnak előre léteznie kell.
A fájlok és a katalógus mentését együtt kezeld. A preview felhasználójának
írási jog kell mindkét helyhez (az SQLite könyvtárához is).

A Pi-n telepítés előtt ellenőrizd, hogy a Node-RED **ugyanazt** a `robot.db`-t
olvassa, és a `maps` tábla `home_x`, `home_y`, `home_theta` mezői felvehetnek
`NULL`-t (`sqlite3 /abszolút/út/robot.db 'PRAGMA table_info(maps);'`). A fenti
alapséma ezt engedi; meglévő adatbázist a preview nem migrál. A webes
mentéshez a 4. pontban szereplő mindkét origin szükséges. A Mapping mód a
mentéshez legfeljebb 15 másodperces térképmintát használ (a Jazzy minta
`map_update_interval` értéke 5 másodperc).

**Visszaállítás:** állítsd le a `lidar-workspace-preview.service`-t. Távolítsd
el a hozzáadott `WORKSPACE_PREVIEW_ORIGIN` sort, állítsd vissza a mentett
web/backend kódot, és indítsd újra a `lidar-auth.service`-t. Ehhez az auth DB-t
nem kell visszaállítani vagy másolni. Ne indíts motoros bringupot a rövid
betápkábellel végzett próba részeként.

---

## 3.6. Nav2-próba lekapcsolt motortáppal

A profil külön kézi, egyszeri próba. Nem szolgáltatáscsere és nem gurulási
engedély. A futó szolgáltatásokhoz külön jóváhagyás nélkül ne nyúlj.

1. Ellenőrizd a Jazzy és RF2O környezetet, a soros LiDAR-eszközt, a meglévő
   `nav2_params.yaml`-t, a helyszínhez illeszkedő YAML–PGM térképet és az AMCL
   kezdőpózát. Ne hagyatkozz a hiányzó `szoba_terkep.yaml` alapértékre.
2. **Fizikailag kapcsold le a motortápot**, és hagyd leválasztva a teljes próba
   alatt. Ellenőrizd, hogy nem fut másik előnézet, kézi vezérlő, motoros
   bringup vagy a LiDAR-t használó folyamat. Ha valamelyik előfeltétel nem
   ellenőrizhető, ne indítsd a próbát.
3. Az új kód külön `robot/` könyvtárából, az ellenőrzött Jazzy/RF2O
   környezetben indíts. A változók csak ellenőrzött abszolút útvonalakat
   tartalmazzanak (`CONFIG_ROBOT_ROOT`: a Pi meglévő konfigurációinak
   `robot/` könyvtára). A példában a 78-as domainnek szabadnak kell lennie.

   ```bash
   cd "${STAGED_ROBOT_ROOT:?}" &&
   python3 -m preview --robot-root "${CONFIG_ROBOT_ROOT:?}" \
     --serial "${SERIAL:?}" --map-yaml "${MAP_YAML:?}" --ros-domain-id 78 \
     --loopback-udp --stationary-navigation
   ```

4. Indíts külön Node példányt szabad loopback porton, új `AUTH_DB_PATH`-szal,
   `WORKSPACE_PREVIEW_ORIGIN=http://127.0.0.1:19190` értékkel, kézi
   vezérlőadapter nélkül (`MANUAL_CONTROL_SOCKET` nincs beállítva). Ne
   használd az éles konfigurációt vagy adatbázist. A külön példány a kezelő
   gépéről SSH-porttovábbítással érhető el.
5. A **Route planning** módban a helyi ROS-gráfban ellenőrizd, hogy csak a
   `map_server` ad ki `/map`-et, és a vezérlő kizárólag a
   `/workspace_stationary/velocity` témára küld, amelyre hajtás nem iratkozik
   fel. Ezután kövesd a [Workspace-próbát](../docs/workspace-live.md#nav2-próba-lekapcsolt-motortáppal).
   A végén állítsd le a két kézzel indított folyamatot; a motortáp maradjon
   lekapcsolva.

---

## 4. Nginx / 80-as port — bypass figyelmeztetés

Ha az Nginx a 80-as porton **közvetlenül** a `web/public`-t szolgálja ki, akkor
a szerveroldali gate megkerülhető a 80-as porton (a login kihagyható). Ezért:

- vagy tiltsd le az Nginx statikus site-ját, és használd a Node service-t a
  8080-on;
- vagy állítsd be az Nginxet **reverse proxy**-nak a Node service felé
  (`proxy_pass http://127.0.0.1:8787;`), és a `web/public`-ot ne szolgáld ki
  közvetlenül.

Ellenőrzés (ha van Nginx a 80-on):

    curl -I http://<pi>/

A gyökérnek a Node gate-hez kell irányítania (`302` vagy proxy), **nem** adhat
`200`-at a statikus `index.html`-re. Ha 200-at ad, a login megkerülhető.

A `webui.service` (python) és a `lidar-auth.service` ne fusson egyszerre.

---

## 5. Karbantartás

### 5.1. Admin CLI

    sudo -u admin /usr/local/bin/lidar-auth-users list

    read -rsp "Password: " PW; echo
    printf '%s' "$PW" | sudo -u admin /usr/local/bin/lidar-auth-users passwd \
      --email alex@example.com --password-stdin
    unset PW

    sudo -u admin /usr/local/bin/lidar-auth-users remove \
      --email alex@example.com --yes

A `passwd` visszavonja a felhasználó összes sessionjét. A `remove` a
sessionöket is törli (FK cascade).

### 5.2. Backup

    sudo -u admin mkdir -p /home/admin/backups
    sudo -u admin /usr/local/bin/lidar-auth-users backup \
      --out /home/admin/backups/auth-$(date +%F).db
    chmod 600 /home/admin/backups/auth-*.db

A backup jelszó-hasheket tartalmaz: kezeld úgy, mint a DB-t.

### 5.3. Restore

    sudo systemctl stop lidar-auth.service
    sudo rm -f /home/admin/lidar-robot/lidar-robot/robot/data/auth.db-wal \
               /home/admin/lidar-robot/lidar-robot/robot/data/auth.db-shm
    sudo cp /home/admin/backups/auth-2026-01-01.db \
      /home/admin/lidar-robot/lidar-robot/robot/data/auth.db
    sudo chown admin:admin /home/admin/lidar-robot/lidar-robot/robot/data/auth.db
    sudo chmod 600 /home/admin/lidar-robot/lidar-robot/robot/data/auth.db
    sudo systemctl start lidar-auth.service

A WAL/SHM fájlokat a restore előtt törölni kell, ha maradtak (a service
stopped állapotában). Ha a backup régebbi sémájú, a service induláskor migrálja.

### 5.4. Upgrade

    cd /home/admin/lidar-robot && git pull
    sudo systemctl restart lidar-auth.service

A séma-migráció induláskor fut; előtte készíts backupot. A statikus fájlok
`no-cache`-el mennek, így a böngésző frissít.

### 5.5. Uninstall

    sudo systemctl disable --now lidar-auth.service
    sudo rm /etc/systemd/system/lidar-auth.service
    sudo systemctl daemon-reload
    # a DB-t csak akkor töröld, ha nem kell:
    # sudo rm /home/admin/lidar-robot/lidar-robot/robot/data/auth.db*

---

## 6. Offline ellenőrzés

- A backend **nem** hív külső szolgáltatást: nincs CDN, nincs npm, nincs e-mail,
  nincs DNS-alapú függőség.
- A Pi a saját SQLite fájljából dolgozik; a fejlesztőgép lecsatlakoztatása után
  is működik.
- A UI Google Fontsot tölt be; internet nélkül fallback fontra vált (ez a
  frontend meglévő viselkedése, nem a backend függősége).

Teszt:

1. Bontsd a fejlesztőgép hálózatát, és a Pi-t külön elérve nyisd meg:
   `http://<pi-ip>:8080/auth.html#/auth`.
2. Regisztrálj vagy lépj be az admin CLI-vel létrehozott fiókkal.
3. A Map Selection és a workspace betölt; a Sign out után a login jelenik meg.
4. Indítsd újra a service-t (`sudo systemctl restart lidar-auth.service`), majd a
   böngészőt: a remember session megmarad.
5. Indítsd újra a Pi-t: a service automatikusan indul, a session megmarad.

---

## Régi, különálló bringup sorrendje (nem az integrált pi5-ros profil)

1. Web UI auth service (ajánlott):
   `sudo systemctl disable --now webui.service` +
   `sudo systemctl enable --now lidar-auth.service`
   (vagy statikus demó: `webui.service`)
2. Node-RED:  `sudo systemctl enable --now nodered`  + flows.json importálása
3. ROS:       `sudo systemctl enable --now robot-bringup.service`

Böngésző: http://<raspberry-ip>:8080  ->  Design/Mock Mode kapcsoló -> Live mód
