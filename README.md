# Tannenbaumaktion – Karte der Tannenbaumhaufen

Webservice für die Tannenbaumaktion:

- **Sammeltrupps** tragen ihre Tannenbaumhaufen auf der Karte ein (GPS-Position oder Karte verschieben),
  machen ein Foto und markieren, ob der Tannenbaumhaufen **bereit zur Abholung** ist oder noch nicht.
- **Fahrer** sehen nur die ihnen von der Orga zugewiesenen Tannenbaumhaufen (grün = bereit, orange = noch
  nicht bereit), haben eine Liste
  sortiert nach Entfernung, können die Navigation starten und Tannenbaumhaufen als **abgeholt** markieren
  (mit „Rückgängig“).
- **Orga** darf alles und **verwaltet die Benutzer**: anlegen, Rolle und Passwort ändern, sperren, löschen.
  Außerdem **weist die Orga** jeden offenen Tannenbaumhaufen **einem Fahrer zu** und sieht den Fahrer am
  Marker. Nicht zugewiesene Tannenbaumhaufen sieht kein Fahrer.
- **Alle** können ihr eigenes Passwort ändern (Tipp auf den eigenen Namen oben links). Dabei werden
  alle anderen Geräte dieses Benutzers abgemeldet.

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

## Produktion

GitHub Actions baut bei jedem Push das Image `ghcr.io/jabertwo/tba-maps` (Tags: `latest` für `main`,
Branch-Name, `sha-<commit>`, bei Tags `v1.2.3` auch `1.2.3`).

Der Container braucht:

- eine **PostgreSQL**-Datenbank (getestet mit Version 17), das Schema legt die App beim Start selbst an,
- ein **Volume für `/data`** (Fotos),
- einen **Reverse-Proxy mit HTTPS** davor; die App lauscht auf Port **8000** und wertet
  `X-Forwarded-*`-Header aus.

Ohne HTTPS geben die Handys kein GPS frei, und die Sitzungs-Cookies sind standardmäßig nur über HTTPS gültig.

### Automatische Updates

- **Dependabot** prüft wöchentlich GitHub Actions, Basis-Images (`Dockerfile`, `docker-compose.yml`),
  Python-Pakete (`app/requirements.txt`) und Leaflet (`package.json`).
- **Minor- und Patch-Updates** werden automatisch gemergt, wenn das Image baut und der Smoke-Test
  besteht (App startet mit PostgreSQL, Anmeldung, Foto-Upload, Leaflet wird ausgeliefert). Danach wird
  `latest` neu gebaut.
- **Major-Updates** bleiben als Pull Request offen und müssen von Hand geprüft und gemergt werden.
- **Täglich** wird das Image neu gebaut, damit Sicherheitsupdates der Basis-Images ankommen.

### Umgebungsvariablen

| Variable           | Bedeutung                                                                       | Standard |
|--------------------|---------------------------------------------------------------------------------|----------|
| `DATABASE_URL`     | PostgreSQL-Verbindung, z. B. `postgresql://tba:geheim@db:5432/tba`              | `postgresql://tba:tba@db:5432/tba` |
| `SECRET_KEY`       | Signatur der Sitzungs-Cookies, langer Zufallswert (**Pflicht**, sonst sind nach jedem Neustart alle abgemeldet) | zufällig pro Start |
| `ADMIN_USERNAME`   | Name des ersten Orga-Benutzers                                                  | `orga` |
| `ADMIN_PASSWORD`   | Dessen Passwort (siehe unten)                                                   | – |
| `COOKIE_SECURE`    | Cookies nur über HTTPS senden; nur für lokale Tests ohne HTTPS auf `false`      | `true` |
| `SESSION_DAYS`     | Wie lange man angemeldet bleibt (Tage)                                          | `30` |
| `DATA_DIR`         | Verzeichnis für Fotos                                                           | `/data` |
| `MAX_UPLOAD_MB`    | Maximale Größe eines hochgeladenen Fotos (MB)                                   | `25` |
| `APP_TITLE`        | Titel der App                                                                   | `Tannenbaumaktion` |
| `MAP_CENTER_LAT`   | Breitengrad des Kartenmittelpunkts beim ersten Öffnen                           | `51.96825` (Besselweg 6, Münster) |
| `MAP_CENTER_LNG`   | Längengrad des Kartenmittelpunkts                                               | `7.58081` |
| `MAP_ZOOM`         | Startzoom                                                                       | `15` |
| `TILE_URL`         | URL-Vorlage der Kartenkacheln                                                   | `https://tile.openstreetmap.org/{z}/{x}/{y}.png` |
| `TILE_ATTRIBUTION` | Quellenangabe der Kacheln (HTML)                                                | OpenStreetMap-Mitwirkende |
| `POLL_SECONDS`     | Intervall, in dem sich die Karte aktualisiert (Sekunden)                        | `15` |

Boolesche Werte akzeptieren `1`, `true`, `yes`, `on`, `ja`; alles andere gilt als `false`.

Der Orga-Benutzer aus `ADMIN_PASSWORD` wird nur angelegt, solange es **keinen aktiven Orga-Benutzer** gibt.
Hat man sich ausgesperrt, reicht ein Neustart mit gesetztem `ADMIN_PASSWORD`. Danach kann die Variable
wieder entfernt werden.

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

Zu sichern sind die PostgreSQL-Datenbank und das `/data`-Volume, z. B.:

```bash
pg_dump "$DATABASE_URL" > backup.sql
docker run --rm -v <fotos-volume>:/data -v "$PWD":/out alpine tar czf /out/fotos.tgz -C /data .
```
