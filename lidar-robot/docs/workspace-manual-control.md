# Workspace — kézi vezérlés

A Workspace **Manual Control** panelje a korábbi, bázispontra küldő gomb helyén van.
A térképválasztás és a LiDAR-nézet nem változik. Ez nem útvonaltervezés, és a kézi
vezérlés elérhetősége független a `/scan` kapcsolatától.

## Használat

1. Jelentkezz be a Node szolgáltatáson keresztül, és nyisd meg a Workspace-t.
2. Kapcsold ki a **Demo** módot. Ha a panel elérhetőnek jelzi a vezérlést, tartsd
   lenyomva a **Forward**, **Backward**, **Left** vagy **Right** gombot. Egérrel,
   érintéssel, illetve a fókuszált gombon Space vagy Enter nyomva tartásával működik.
3. Engedd el a gombot, vagy kattints a **STOP**-ra. Fókuszvesztéskor, lapváltáskor,
   kijelentkezéskor és Demo módba kapcsoláskor a böngésző megszakítja a vezérlést.
   Újracsatlakozás után a mozgáshoz új gombnyomás kell.

Egyszerre egy gombnyomás foglalhatja le a vezérlést, akkor is, ha több lap ugyanazzal
az Auth-sessionnel fut. A Live módban elérhető **STOP** a másik lap foglalását is
megszünteti. A szoftveres STOP nem helyettesíti a motor tápjának fizikai lekapcsolását.

## Parancsút és megállás

- A böngésző az azonos originen hívja a `GET` / `POST /api/workspace/manual-control`
  végpontot. A Node minden kérésnél érvényes sessiont kér; a POST csak JSON, pontosan
  egyező `Origin` fejléc és a megengedett mezők mellett megy tovább. A böngésző nem
  választhat ROS-topikot, sebességet vagy munkamenet-azonosítót.
- A Node a `MANUAL_CONTROL_SOCKET` helyi Unix socketen éri el a ROS-illesztőt. Üres
  beállítással nincs vezérlés. A socket könyvtára privát, a Node és az illesztő
  azonos helyi felhasználóként fut. Az illesztő nem nyit TCP-portot.
- A `GET` elérhetőséget, foglaltságot és generációazonosítót ad. A `claim`
  lefoglal, de nem mozgat. A `heartbeat` csak élő foglalásra érvényes; egy foglaláson
  belül az irány nem váltható. A `release` csak a saját foglalást, a `stop` az
  aktuális foglalást és a korábbi generációval indított foglalási kérelmeket is érvényteleníti.
- Az illesztő a meglévő `/motor_controller` felé küld `geometry_msgs/msg/Twist`
  üzenetet az integrált profilban a célkövetéssel közös `/supervised_drive` topikra. Az irányok a régi kézi tesztoldal értékeit használják:
  előre/hátra ±0,2 m/s, balra/jobbra ±0,5 rad/s, a többi komponens nulla. Nem indulhat
  kézi vezérlés, ha nincs meg a motorvezérlő feliratkozása vagy más `/supervised_drive`
  publikálót lát az illesztő.
- A böngésző nyomva tartás közben kb. 150 ms-onként küld életjelet. **Ha a leállító
  kérés nem ér célba**, az illesztő az utolsó elfogadott életjel után 500 ms-nál
  lejártnak tekinti a foglalást, és a következő watchdog-ellenőrzéskor (névleg 20 ms-os
  ciklus) nullát publikál. Lejárt foglalást késve érkező életjel sem indít újra. Ha maga az
  illesztő vagy a ROS-kapcsolat áll le, a közös kimenetre átirányított motorvezérlő külön, 0,3 s-os
  parancsszünet-watchdogja a tartalék. A tényleges mechanikai megállási időt még mérni kell.

## Ellenőrzés helyben, motor nélkül

A repó gyökeréből, már telepített `playwright-core` és Chromium mellett:

```bash
cd lidar-robot
PYTHONDONTWRITEBYTECODE=1 python3 -m unittest discover -s robot/tests -v
cd server
npm test
PLAYWRIGHT_CORE=/absolute/path/to/playwright-core node --test test/manual-control-browser.cjs
```

A böngészőteszt ideiglenes auth szervert indít és valódi Chromiumban hajtja meg a
panelt. A Python illesztő a parancsokat tesztkimenetre írja, ROS és motor nélkül.

Kézi böngészőpróbához a belső `lidar-robot/` könyvtárból, egy külön Bash terminálban:

```bash
run=$(mktemp -d) && (
    python3 -B -u server/test/manual-control-robot-fixture.py "$run/control.sock" &
    adapter=$!
    trap 'kill "$adapter" 2>/dev/null; wait "$adapter" 2>/dev/null; rm -f "$run"/{auth.db,auth.db-shm,auth.db-wal}; rmdir "$run"' EXIT
    AUTH_PORT=8787 AUTH_DB_PATH="$run/auth.db" \
        MANUAL_CONTROL_SOCKET="$run/control.sock" node server/server.js
)
```

A `ready` kiírás után hozz létre tesztfiókot a `http://127.0.0.1:8787/auth.html#/auth/register`
oldalon, majd nyisd meg a `http://127.0.0.1:8787/workspace.html`-t. Kapcsold ki a
Demo módot. Nyomva tartott **Forward** mellett a terminálon `[0.2, 0.0]`,
elengedésre `[0.0, 0.0]` jelenik meg. A próba `Ctrl+C`-vel állítható le. A
motor nélküli próbához nem kell ROS bridge vagy térképkatalógus.

## Pi-próba: ROS-üzenetek, motor nélkül

Kikapcsolt motortáppal, Jazzy alatt sikerült a próba: ideiglenes Node a
`127.0.0.1:8787` címen → privát Unix socket → illesztő → `/cmd_vel` → passzív
`Twist` feliratkozó. A próba a 101-es ROS domainen, kizárólag localhoston futott.
Nem indult motorvezérlő, és az éles systemd-szolgáltatásokhoz nem nyúltunk.

- Mind a négy irányban a várt `Twist` érkezett, elengedésre és STOP-ra nulla.
- A második foglalást és a régi foglaláshoz tartozó késői kéréseket az API
  `409`-cel utasította el.
- Elengedés és újabb életjel nélkül 506 ms telt el az utolsó mozgásparancs és
  az első nulla `Twist` vétele között. Ez az üzenetváltást méri, nem a mechanikai megállást.

## Pi-próba: kerékmozgás a Workspace-ből

A kezelő ideiglenes, SSH-alagúton át megnyitott Workspace-ből igazolta, hogy a
robot mind a négy iránygombra a várt módon mozgott. A mechanikai megállási időt
nem mértük. A próba után a motortápot lekapcsolták és a próba folyamatai leálltak.

A rendes indítást a [telepítési útmutató](../deploy/README.md#kézi-vezérlés)
írja le. Új telepítés ellenőrzésénél a kerekeket előbb emeld fel, és a
motortáp csak a Ready állapot és a szabad kerékút ellenőrzése után legyen aktív.
A fizikai lekapcsoló legyen kéznél.
