# Hardver és rendszerkövetelmények

| Egység | Alkatrész | Kapcsolat a szoftverrel |
| --- | --- | --- |
| Vezérlő | Raspberry Pi 5, 64 GB A2 microSD | Ubuntu 24.04 ARM64, ROS 2 Jazzy, Node.js ≥ 22.16 |
| Távolságmérés | RPLiDAR | A `rplidar_ros` adja a `/scan` mérést. Ellenőrizd az eszköz útvonalát a `/dev/serial/by-id/` könyvtárban. |
| Mozgásérzékelés | MPU6050 IMU | I²C, a Pi saját `mpu6050_node.py` fájlja. A lézeres odometriát az RF2O adja, a szűrt kimenet az `/odom`. |
| Hajtás | Két enkóderes DC-motor, DRV8833, bolygókerék | A kézi vezérléshez GPIO-hozzáférés kell. Az enkóderes visszacsatolás nincs igazolva. |
| Váz és tápellátás | Robotváz, LiPo, DC–DC átalakító, BMS és töltő | A Pi stabil 5 V-os, 5 A terhelésre méretezett tápot igényel. A telepített roboton a LiDAR is a közös akkumulátort használja. |

A Pi hálózati neve `pi5-ros.local`, az IP-címe DHCP-vel változhat.
A [telepítési útmutató](../deploy/README.md) sorolja fel a helyi konfigurációkat és jogosultságokat.

**Mozgáspróba előtt** biztosítsd a motortáp fizikai lekapcsolását és a szabad kerékutat.
A webes STOP nem helyettesít fizikai vészleállítót. A [kézi vezérlés próbáját](workspace-manual-control.md)
először stabilan felemelt kerekekkel végezd.
