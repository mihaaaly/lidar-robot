# Mit igazoltunk a roboton?

A [teljes bemutató](ROADMAP.md) egyes részei működtek külön próbákban.
Az újraindítástól a kijelentkezésig tartó, megismételt bemutató még nincs igazolva.

| Terület | Ellenőrzött eredmény | Ami még ellenőrzésre vár |
| --- | --- | --- |
| Belépés és katalógus | A Pi-n futott a webkiszolgáló és a Node-RED. A katalógus kezelése helyi tesztforrással működött. | Mentés a böngészőből, megjelenés a valódi katalógusban és visszatöltés ugyanazon a telepítésen. |
| LiDAR és SLAM | A felmért próbatérkép mentése és visszatöltése után mind a 7544 cella egyezett. | A bemutató helyszínén a mentett térkép és az élő mérés illeszkedése, valamint a kezdőhelyzet pontossága. |
| Kézi vezérlés | A robot mind a négy irányban mozgott. Motor nélkül az elengedés és a STOP nulla sebességparancsot eredményezett. | Előremenetben a robot jobbra húzott. A fizikai megállási időt és a kapcsolatvesztés hatását a hajtáson is ellenőrizni kell. |
| Útvonaltervezés | Mentett térképen a szabad célhoz megjelent az útvonal. A falat és az ismeretlen cellát a felület elutasította. | Élő és mentett térképes tervezés egymás után a teljes demóban. |
| Felügyelt célkövetés | Mentett térképen egy közeli cél elérését a kezelő és a Nav2 is megerősítette. | Nagy fordulásnál és szűk íven a hajtás megakadhat. A 13 cm-es nyomtávra javított ívmenettel is előfordult megszakítás. A többirányú célba érés még nem megbízható. |

A [külön Nav2-próbán](../workspace-live.md#nav2-próba-lekapcsolt-motortáppal)
lekapcsolt motortáppal sikerült aktív célt megszakítani. Ez nem igazol fizikai célba érést vagy megállást.
