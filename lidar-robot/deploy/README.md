# Raspberry Pi – indítás és karbantartás

## A telepített robot használata

Nyisd meg a [webfelületet](http://pi5-ros.local:8080/) a robot megbízható hálózatáról.
Belépés után válaszd a **Live Mode**-ot. Induláskor a robot áll, az előnézet
`idle` állapotú. A **Mapping** indítja a LiDAR-t és a SLAM-ot. A kézi panelen
külön ellenőrizd a **Ready** jelzést. A **Sensors off** nem állítja meg a hajtást.

Mentett térképen a helymeghatározás után a [felügyelt célkövetés](../docs/workspace-live.md#felügyelt-célkövetés-mentett-térképen)
külön megerősítéssel indítható. Az élő SLAM csak útvonalat számol.
A közös akkumulátor a LiDAR-t is táplálja.

[Bemutató menete](../docs/project/ROADMAP.md) · [Élő nézet és tervezés](../docs/workspace-live.md) · [Kézi vezérlés](../docs/workspace-manual-control.md)

### Ha valamelyik funkció nem elérhető

A Pi-n ellenőrizd a szolgáltatásokat és az előnézetet:

```bash
systemctl is-active lidar-auth nodered lidar-workspace-preview lidar-motor-controller
curl -fsS http://127.0.0.1:19190/telemetry
curl -fsS http://127.0.0.1:1880/api/maps
journalctl -u lidar-auth -u lidar-workspace-preview -u lidar-motor-controller -n 80
```

A működő weboldal önmagában nem igazolja a robot kapcsolatát. A
`robot-bringup.service`, a `lidar-robot.service` és a statikus `webui.service`
maradjon letiltva. Ne indíts másik LiDAR- vagy motorvezérlő folyamatot.

## A beállított pi5-ros frissítése

**Nem üres rendszer telepítője.** A célkönyvtár `/home/admin/lidar-robot/lidar-robot`.
A meglévő fiókokra, adatbázisokra, ROS-konfigurációra és Node-RED folyamatokra szükség van.

1. Kapcsold le fizikailag a motortápot. Készíts [mentést](#mentés-és-visszaállítás).
2. Az `admin` felhasználóval egy **külön** kiadási könyvtárból, a `deploy/` mappa
   mellől futtasd: `bash deploy/activate-workspace.sh --motor-power-off`.
3. A szkript telepíti a kódot és a systemd egységeket, majd ellenőrzi a webet,
   az előnézetet és a kézi adaptert. Hiba esetén ne kapcsold vissza a motortápot.
4. Ellenőrizd a bejelentkezést, a katalógust és a **Ready** jelzést. Az első
   mozgáspróbához kövesd a [kézi vezérlés előírásait](#kézi-vezérlés).

## Telepítési feltételek

- [Hardver és tápellátás](../docs/hardware-parts.md), ROS 2 Jazzy, RPLiDAR, RF2O,
  SLAM Toolbox, Nav2, robot_localization, Python 3 és NumPy. Az előnézet a
  `/home/admin/lidar-robot/robot/install/local_setup.bash` környezetet használja.
- Ellenőrizd a LiDAR `/dev/serial/by-id/` útvonalát az [előnézet szolgáltatásában](systemd/lidar-workspace-preview.service)
  és az `admin` sorosport-, I²C- és GPIO-hozzáférését.
- A célkönyvtárban szükséges a `robot/config/` alatti `ekf.yaml`,
  `mapper_params_online_async.yaml`, `nav2_params.yaml` és a `robot/src/mpu6050_node.py`.
  A repó nem helyettesíti a helyi konfigurációt.
- Node.js ≥ 22.16, Node-RED SQLite-bővítménnyel, `sqlite3`, `rsync` és `curl`.

A következő beállítások a már előkészített Pi-re vonatkoznak. A relatív útvonalak
a belső `lidar-robot/` könyvtárból indulnak. Meglévő fájlt ne írj felül mintával.

### Web és bejelentkezés

Az első beállításhoz, ha az env fájl még nem létezik:

```bash
sudo install -m 640 -o root -g admin deploy/lidar-auth.env.example /etc/lidar-auth.env
sudo editor /etc/lidar-auth.env
sudo install -d -m 700 -o admin -g admin /home/admin/lidar-robot/lidar-robot/robot/data
```

- A Pi-n `ALLOW_REGISTRATION=0` ajánlott. DHCP esetén a `PUBLIC_ORIGIN` maradhat üresen,
  egyébként a böngésző sémáját, gépnevét és portját pontosan add meg.
- A [Workspace-kiegészítés](systemd/lidar-auth.service.d/workspace.conf) indítja a
  Node-RED-et és az előnézetet. Alapértékei: `MAPS_UPSTREAM_ORIGIN=http://127.0.0.1:1880`
  és `WORKSPACE_PREVIEW_ORIGIN=http://127.0.0.1:19190`. Az env fájl üres értékei
  is felülírhatják ezeket. A 19190-es port maradjon kizárólag helyi.
- A webkiszolgáló nem biztosít TLS-t. Megbízható hálózatot, SSH-alagutat vagy
  HTTPS-proxyt használj. Az Nginx a Node tényleges portjára továbbítson, ne a
  `web/public` fájljait szolgálja ki. Belépés nélkül a `/` a belépőoldalra irányít.

### Első fiók

    sudo install -m 755 deploy/lidar-auth-users.sh /usr/local/bin/lidar-auth-users

    read -rsp "Password: " PW; echo
    printf '%s' "$PW" | sudo -u admin /usr/local/bin/lidar-auth-users add \
      --email alex@example.com --name "Alex Morgan" --password-stdin
    unset PW

A wrapper az `/etc/lidar-auth.env` beállításait használja. [Fiókkezelés és jelszócsere](../server/README.md#admin-cli).

## Kézi vezérlés

Az integrált Workspace indítja a motorvezérlőt és maga kezeli a kézi adaptert.
A külön `lidar-manual-control.service` maradjon leállítva. Közös kimenet:
`/supervised_drive`, 78-as ROS-domain, helyi Fast DDS UDP-profillal.
Ne fusson mellette rosbridge, más parancskiadó vagy másik motorvezérlő.
A `MANUAL_CONTROL_SOCKET` értéke `/run/lidar-manual-control/control.sock`;
az env fájlban ne írd felül üres sorral. A Node `WORKSPACE_SHARED_DRIVE=1`
beállítása csak a közös vezérlővel használható. A programot és a szolgáltatásokat
együtt frissítsd: az integrált profil a `--live-planning --supervised-drive --manual-socket`
kapcsolókat használja, a korábbi `--short-goal` nélkül.

Az első próbán a kerekek legyenek stabilan felemelve. Csak a **Ready** jelzés
és a szabad kerékút ellenőrzése után adj motortápot. A fizikai lekapcsoló
a webes STOP hibája esetén is legyen elérhető. [Próba és leállítás](../docs/workspace-manual-control.md).

## Térképkatalógus

A Node-RED szerkesztőjében az első beállításkor importáld a
[`flows.json`](../robot/nodered/flows.json) fájlt. A folyamat a
`/home/admin/lidar-robot/lidar-robot/robot/data/robot.db` adatbázist használja.
A pi5-ros gépen ez a `/home/admin/lidar-robot/robot/data/robot.db` fájlra mutató
szimbolikus link. Ellenőrizd a célt, mielőtt új adatbázist hoznál létre.

Ha az adatbázis még nem létezik, hozd létre a táblákat egyszer:

    sqlite3 /home/admin/lidar-robot/lidar-robot/robot/data/robot.db \
      "CREATE TABLE IF NOT EXISTS maps (map_name TEXT, map_file TEXT, home_x REAL, home_y REAL, home_theta REAL, is_active INTEGER); \
       CREATE TABLE IF NOT EXISTS system_logs (level TEXT, source TEXT, message TEXT);"

### Webes térképmentés

Az előnézet a `--save-maps-dir data/saved-maps` könyvtárba menti a YAML–PGM párokat,
és a `--maps-db data/robot.db` adatbázisba írja a bejegyzéseket. A két beállítás együtt
kapcsolja be a mentést; saját telepítésnél a könyvtárnak előre léteznie kell.
A fájlok és a katalógus mentését együtt kezeld. A preview felhasználójának
írási jog kell mindkét helyhez (az SQLite könyvtárához is).

A Pi-n telepítés előtt ellenőrizd, hogy a Node-RED **ugyanazt** a `robot.db`-t
olvassa, és a `maps` tábla `home_x`, `home_y`, `home_theta` mezői felvehetnek
`NULL`-t (`sqlite3 /abszolút/út/robot.db 'PRAGMA table_info(maps);'`). A fenti
alapséma ezt engedi; meglévő adatbázist a preview nem migrál. A webes
mentéshez a katalógus és az előnézet címe is szükséges. A Mapping mód a
mentéshez legfeljebb 15 másodperces térképmintát használ (a Jazzy minta
`map_update_interval` értéke 5 másodperc).

## Mentés és visszaállítás

A frissítés előtt mentsd a telepített kódot, a systemd egységeket, az env fájlt,
a helyi ROS-konfigurációt, a Node-RED folyamatokat és a mentett térképeket.
A `robot.db` tényleges adatbázisáról SQLite-mentést készíts a YAML–PGM párokkal
összhangban, új térkép mentése nélkül. Az auth adatbázis külön mentendő:

    sudo -u admin mkdir -p /home/admin/backups
    sudo -u admin /usr/local/bin/lidar-auth-users backup \
      --out /home/admin/backups/auth-$(date +%F).db
    chmod 600 /home/admin/backups/auth-*.db

A backup jelszó-hasheket tartalmaz: kezeld úgy, mint a DB-t.

Visszaállítás előtt kapcsold le a motortápot, állítsd le az érintett szolgáltatásokat,
és ellenőrizd a mentést, valamint az `AUTH_DB_PATH` útvonalat. A leállított adatbázis
régi WAL/SHM fájljait tedd félre, ne keverd őket a mentéssel. A visszaállított
auth fájl tulajdonosa `admin:admin`, jogosultsága `0600` legyen. A térképkatalógust
a hozzá tartozó fájlokkal együtt állítsd vissza. Újraindítás után ellenőrizd a
szolgáltatásokat, a belépést és a térképeket.

## Nav2-próba lekapcsolt motortáppal

Ez külön diagnosztikai próba, **nem része a normál indításnak**.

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
