# Tannenbaumaktion – Karte der Tannenbaumhaufen

Webservice für die Tannenbaumaktion:

- **Sammeltrupps** tragen ihre Tannenbaumhaufen auf der Karte ein (GPS-Position oder Karte verschieben),
  machen ein Foto und markieren, ob der Tannenbaumhaufen **bereit zur Abholung** ist oder noch nicht.
- **Fahrer** sehen alle Tannenbaumhaufen (grün = bereit, orange = noch nicht bereit), haben eine Liste
  sortiert nach Entfernung, können die Navigation starten und Tannenbaumhaufen als **abgeholt** markieren
  (mit „Rückgängig“).
- **Orga** darf alles und **verwaltet die Benutzer**: anlegen, Rolle und Passwort ändern, sperren, löschen.

Die Oberfläche ist für Handys mit Handschuhen ausgelegt: sehr große Knöpfe, kaum Texteingabe, ein Tipp zum
Speichern („✔ Bereit zur Abholung“ / „⏳ Noch nicht bereit“). Die Karte aktualisiert sich automatisch alle
15 Sekunden. Fotos werden schon auf dem Handy verkleinert; der Server entfernt außerdem die EXIF-Daten.
Man bleibt 30 Tage angemeldet.

Technik: FastAPI (Python) + PostgreSQL, Leaflet mit OpenStreetMap-Karten. Fotos liegen im Volume `/data`.

## Lokal testen

```bash
docker compose up --build
```

Dann <http://localhost:8080> öffnen und mit **orga / orga** anmelden. Über „👥 Benutzer“ legt man
Sammeltrupps und Fahrer an.

- Den Standort gibt der Browser nur über HTTPS oder `localhost` frei. Am Handy im WLAN
  (`http://<rechner-ip>:8080`) geht alles außer GPS.
- In den Chrome-DevTools kann man mit der Geräte-Ansicht und „Sensors → Location“ eine Position vortäuschen.
- Alles zurücksetzen: `docker compose down -v`

## Produktion (hinter Traefik)

`docker-compose.prod.yml` startet App und PostgreSQL. Die Datenbank hängt nur im internen Netz, die App
zusätzlich im externen Traefik-Netz (Standard: `traefik`) und bekommt die Router-Labels.

```bash
cp .env.example .env     # Domain, Passwörter, Traefik-Einstellungen eintragen
docker compose -f docker-compose.prod.yml up -d --build
```

Variablen in der `.env`:

| Variable                | Bedeutung                                                         | Standard        |
|-------------------------|-------------------------------------------------------------------|-----------------|
| `TBA_DOMAIN`            | Domain für den Traefik-Router (**Pflicht**)                       | –               |
| `POSTGRES_PASSWORD`     | DB-Passwort, nur Buchstaben/Ziffern (**Pflicht**)                 | –               |
| `SECRET_KEY`            | Signatur der Sitzungs-Cookies (**Pflicht**)                       | –               |
| `ADMIN_USERNAME`        | Erster Orga-Benutzer                                              | `orga`          |
| `ADMIN_PASSWORD`        | Dessen Passwort                                                   | –               |
| `TRAEFIK_NETWORK`       | Externes Docker-Netz von Traefik                                  | `traefik`       |
| `TRAEFIK_ENTRYPOINT`    | HTTPS-Entrypoint                                                  | `websecure`     |
| `TRAEFIK_CERTRESOLVER`  | Cert-Resolver                                                     | `letsencrypt`   |
| `MAP_CENTER_LAT/LNG`    | Kartenmittelpunkt beim ersten Öffnen                              | Besselweg 6     |
| `MAP_ZOOM`              | Startzoom                                                         | `15`            |
| `TBA_IMAGE`             | Image-Name (z. B. aus einer Registry statt lokalem Build)         | `tannenbaumaktion:latest` |

Der Orga-Benutzer aus `ADMIN_PASSWORD` wird nur angelegt, solange es **keinen aktiven Orga-Benutzer** gibt.
Hat man sich ausgesperrt, reicht ein Neustart mit gesetztem `ADMIN_PASSWORD`.

Weitere App-Variablen (optional): `SESSION_DAYS`, `APP_TITLE`, `TILE_URL`, `TILE_ATTRIBUTION`,
`POLL_SECONDS`, `MAX_UPLOAD_MB`.

## Benutzer und Rechte

| Rolle        | Darf                                                                                  |
|--------------|---------------------------------------------------------------------------------------|
| Sammeltrupp  | Tannenbaumhaufen anlegen, Foto ändern, bereit/nicht bereit setzen, nicht abgeholte löschen |
| Fahrer       | Tannenbaumhaufen als abgeholt markieren (und zurücknehmen), Navigation                 |
| Orga         | alles, inkl. Benutzerverwaltung                                                        |

Wird ein Benutzer gesperrt oder sein Passwort von der Orga geändert, ist er sofort abgemeldet. Die eigene
Rolle kann man nicht ändern und sich selbst nicht sperren/löschen, sodass immer mindestens ein Orga-Zugang
bleibt.

## Backup

```bash
docker compose -f docker-compose.prod.yml exec db pg_dump -U tba tba > backup.sql
docker run --rm -v tannenbaumaktion_photos:/data -v "$PWD":/out alpine tar czf /out/fotos.tgz -C /data .
```
