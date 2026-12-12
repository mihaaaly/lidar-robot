# Térképválasztás

A térkép kiválasztása **nem vált térképet a roboton**. A mentett térkép
a **Route planning** indításakor töltődik be.

1. Bejelentkezés után keress név vagy fájlnév alapján. Válassz térképet,
   majd kattints az **Open in Sensor Workspace** gombra.
2. Ellenőrizd a kiválasztott térkép nevét. Élő térképezéshez mentett térkép
   nélkül is megnyithatod a Workspace-t.
3. A telepített Pi-profilban indítsd a tervezést. Mentett térképnél induláskor
   hagyd állni a robotot, amíg a LiDAR-mérés alapján meghatározza a helyzetét.
   Bizonytalan illeszkedésnél próbálj jellegzetesebb helyet vagy használj élő térképet.
4. A **Calculate route** csak előnézetet készít. A [térkép mentése](workspace-live.md#élő-térkép-mentése)
   új katalógusbejegyzést hoz létre, de nem váltja át az aktív térképet.

## Ha nincs meg a térkép

- **Nem érhető el a katalógus:** ellenőrizd a Node-RED kapcsolatát és a `MAPS_UPSTREAM_ORIGIN` beállítást, majd válaszd a **Retry** vagy **Retry catalog** gombot.
- **Eltűnt a kiválasztás:** a böngésző a `lidar.map` azonosítóját az aktuális katalógusban keresi. Hiányzó bejegyzés helyett nem választ másikat.
- **Csak mintatérképek látszanak:** a statikus demó saját adatokat használ. A szerveres katalógus hiba esetén sem vált át mintákra.

[Helyi katalóguspróba](../server/README.md#try-the-catalog-without-the-raspberry-pi) · [Adatformátum](interface.md#3-térkép-adatszerkezet)
