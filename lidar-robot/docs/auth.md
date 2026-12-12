# Bejelentkezés

A [webkiszolgáló](../server/README.md) védi a térképválasztót (`/`), a
Workspace-t (`/workspace.html`) és a robot API-ját. A böngészőben tárolt
jelzők önmagukban nem adnak hozzáférést.

| Cím | Funkció |
| --- | --- |
| `/auth.html#/auth` | Kezdőoldal |
| `/auth.html#/auth/login` | Bejelentkezés |
| `/auth.html#/auth/register` | Fiók létrehozása, ha engedélyezett |

## Szerveres használat

- A Pi-n az első fiókot az [adminisztrációs parancsokkal](../server/README.md#admin-cli) hozd létre. A nyílt regisztráció maradjon kikapcsolva (`ALLOW_REGISTRATION=0`).
- A munkamenetet a szerver azonosítja a HttpOnly `lidar_session` cookie alapján. A lejárat 24 óra, **Remember me** esetén 7 nap. Kijelentkezéssel a munkamenet megszűnik.
- Ha a szerver nem elérhető, a felület nem vált át demóbelépésre. `403 forbidden_origin` esetén ellenőrizd, hogy a `PUBLIC_ORIGIN` pontosan egyezik-e a böngészőben használt címmel, a portot is beleértve.
- A Node szolgáltatás önmagában nem biztosít HTTPS-t. Csak megbízható hálózaton vagy [védett kapcsolaton](../deploy/README.md) használd.

## Statikus demó

A [helyi felületpróbához](../../README.md#static-ui-demo) használj kitalált adatokat.
A munkamenetet a böngésző tárolja, jelszót nem ment. Ez nem hozzáférés-védelem:
a statikus felület nem kommunikál a robottal, és nem helyettesíti a Pi webkiszolgálóját.
