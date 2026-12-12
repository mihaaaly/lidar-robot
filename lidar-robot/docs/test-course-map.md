# Próbatérkép felmérése lekapcsolt motortáppal

A cél nem a teljes szoba feltérképezése. A következő Nav2-próbához elég egy
kicsi, jól felismerhető pályarész, amelyen a kezdőhely és egy szabad cél közötti út
folytonos, és a robot körül van hely a Nav2 biztonsági ráhagyásának. A próba
nem igényli a hajtás javítását: **a motortáp végig fizikailag lekapcsolva marad**, a
kézi vezérlőgombokat nem használjuk. Ha a robot így nem tolható könnyen, vagy a
kábel nem ér el megfelelő szabad területig, a felmérést halasszuk el.

## Felmérés

1. Jelöld meg a kezdőpontot és a robot irányát. Válassz olyan területet, ahol a
   LiDAR legalább két jól megkülönböztethető támpontot lát, például egy sarkot
   és egy ajtónyílást. Tervezz rövid oda-vissza utat a laza kábel határán belül;
   ne a még fel nem mért térképrész vagy a fal mellé kerüljön a cél.
2. A külön, hajtás nélküli előnézetben indíts új **Mapping** munkamenetet;
   a régi mérést ne használd kiindulásként. Kész állapotban a **Live Map**
   nézeten legyen rács, robotpóz és friss LiDAR-adat. Az IMU kalibrációja alatt
   a robot maradjon mozdulatlan. Rögzítsd a kezdő `map → base_link` x/y/yaw-t.
3. Lassan, kézzel told végig az előre kijelölt szakaszon, majd térj vissza
   ugyanahhoz a jelöléshez, ugyanabban az irányban. Ne emeld fel a robotot, ne
   takard a LiDAR-t és ne feszítsd a kábelt. Megállás után rögzítsd újra a pózt.
   Nézd meg, hogy a friss pontok a falakra esnek-e, nem duplázódtak-e a falak,
   és a kijelölt út látszik-e a térképen folyamatos szabad sávként. A kezdő és
   záró póz eltérése visszatérési hiba, nem a teljes térkép pontossága. Ha az
   eltérés vagy a térkép alakja megkérdőjelezi a kezdőhelyet vagy a járható
   sávot, ezt a felmérést ne használd a Nav2-próbához.

## Mentés az aktív SLAM-ból

A Pi-n ugyanazt a Jazzy környezetet, ROS-domaint és loopback DDS-profilt
használd, mint a jóváhagyott előnézet. A `PREVIEW_DOMAIN` az ellenőrzött domain,
a `PREVIEW_DDS_PROFILE` a futó példány `fastdds-loopback.xml` fájljának abszolút
útvonala. Ezeket a futó példány alapján kell kitölteni, nem az előző próba
értékeiből kikövetkeztetni.

```bash
source /opt/ros/jazzy/setup.bash
export ROS_DOMAIN_ID="${PREVIEW_DOMAIN:?}"
export ROS_AUTOMATIC_DISCOVERY_RANGE=SYSTEM_DEFAULT RMW_IMPLEMENTATION=rmw_fastrtps_cpp
export FASTRTPS_DEFAULT_PROFILES_FILE="${PREVIEW_DDS_PROFILE:?}"
unset ROS_LOCALHOST_ONLY ROS_STATIC_PEERS FASTDDS_BUILTIN_TRANSPORTS
ros2 topic info /map --no-daemon --spin-time 3 --verbose
```

A `/map` egyetlen kiadója a `slam_toolbox` legyen (`nav_msgs/msg/OccupancyGrid`,
`RELIABLE`, `TRANSIENT_LOCAL`). A kezdő- és zárópóz külön rögzíthető a
`ros2 run tf2_ros tf2_echo map base_link` paranccsal. Még **Mapping** módban,
**Sensors off** vagy módváltás előtt ments. Ne írj felül meglévő térképet:

```bash
(
  umask 077
  mkdir -p -- "$HOME/lidar-maps" &&
  MAP_DIR=$(mktemp -d "$HOME/lidar-maps/course.XXXXXXXX") &&
  ros2 run nav2_map_server map_saver_cli -t /map -f "$MAP_DIR/map" \
    --fmt pgm --mode trinary --ros-args -p save_map_timeout:=10.0 &&
  test -s "$MAP_DIR/map.yaml" && test -s "$MAP_DIR/map.pgm" &&
  printf 'Saved map: %s\n' "$MAP_DIR/map.yaml"
)
```

Ha nincs `Saved map:` sor, a mentés nincs igazolva. Tartsd együtt a két fájlt;
a YAML `image` mezője a mellette lévő `map.pgm`-re mutasson. A mentett pár nem
SLAM-munkamenet és ez a parancssoros eljárás nem ír a térképkatalógusba.
A katalógusba mentéshez használható a [Workspace gombja](workspace-live.md#élő-térkép-mentése).

## Elfogadás a Nav2-próba előtt

Külön jóváhagyás után töltsd vissza a mentett térképet a motorvezérlő nélküli
**Route planning** módban. A robot legyen a megjelölt kezdőponton. A `/map`
egyetlen kiadója ekkor a `map_server` legyen. A térkép csak akkor elfogadott,
ha az AMCL friss póza és iránya illeszkedik a helyszínhez, a LiDAR-pontok a
falakra esnek, és a **Calculate route** a szabad sávon át valóban megtervez egy
útvonalat. Ezen a ponton még ne indíts `NavigateToPose` célt. Az aktív cél
megszakítása külön [álló Nav2-próba](workspace-live.md#nav2-próba-lekapcsolt-motortáppal).
