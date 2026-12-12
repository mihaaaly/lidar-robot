# Robotoldali szolgáltatások

A telepített Pi-n a [Workspace-profil](../deploy/README.md) indítja a szolgáltatásokat.
A régi `robot-bringup.service` maradjon letiltva: ugyanazt a LiDAR-t használná.

| Útvonal | Feladat |
| --- | --- |
| `preview/` | [Élő nézet, SLAM, mentés, helymeghatározás és útvonaltervezés](../docs/workspace-live.md) |
| `manual_control.py`, `src/motor_controller.py` | [Kézi vezérlés és leállítás](../docs/workspace-manual-control.md) |
| `nodered/flows.json` | Térképkatalógus és a Workspace-től független régi Go Home folyamat |
| `data/robot.db`, `data/saved-maps/` | A katalógus és a mentett térképek. Ezeket együtt kell menteni. |
| `launch/robot_bringup.launch.py` | Külön diagnosztikai profil a LiDAR-hoz, a rosbridge-hez és a Foxglove-hoz |

A [hardver](../docs/hardware-parts.md) mellett a Pi helyi konfigurációi és az RF2O
telepítése is szükséges. A repó önmagában nem egy teljes Pi-rendszerkép.

## Tesztek hardver nélkül

Ebből a könyvtárból:

```bash
python3 -B -m unittest discover -s tests
python3 -B -m unittest discover -s preview/tests -t .
```
