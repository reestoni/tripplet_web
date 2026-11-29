# TrippleT Web – Installation auf der VM und Entwicklungsablauf

Stand 2026-11-29. Skripte in `deploy/`, Schritt-für-Schritt-Anleitung zum Durchklicken: `deploy/install_guide.html`.
**Freigeschaltet seit 2026-11-29:** Die Web-App startet mit `dev_local` und `dev` (`ALLOWED_MODES` in
`backend/app/core.py`); `prod` nur zusammen mit `TRIPPLET_WEB_ALLOW_PROD=1`, das `install.ps1` für die Instanz
`prod` selbst in die `web.env` schreibt (zusammen mit `TRIPPLET_WEB_AUTO_ANALYSE=1`).

Einzige Ausnahme heute (Nutzerfreigabe 2026-11-16): lokale Prod-Tests auf dem PC mit `start_prod.ps1`
(Port 8010, nur 127.0.0.1, `TRIPPLET_MODE=prod` nur zusammen mit `TRIPPLET_WEB_ALLOW_PROD=1`, eigenes Cookie,
rotes Abzeichen „LOCAL · PROD“). Alles, was dort gespeichert wird, ist echt.

## Überblick (Nutzerentscheid 2026-11-29: direkt prod, keine Test-Instanz auf der VM)

```
Browser (Firmennetz)  ->  https://tripplet.heberlein.local   (Beispiel-Name)
   |
Windows-VM:  Caddy :443 (HTTPS, Zertifikat der Firmen-CA)  ->  127.0.0.1:8000  Dienst TrippleTWeb-prod
             C:\TrippleTWeb\releases\<Release>\{core, web}   (mehrere nebeneinander, current.txt zeigt die aktive)
   |
MySQL prod (10.50.212.60)   ·   Fileserver \\heb-fil-003\heberlein (= H:)
```

- Die App lauscht nur auf 127.0.0.1, von aussen erreichbar ist nur Caddy.
- **Ein Prozess, mit Absicht** (Papierkorb-Vorschauen, Smart-Chart-Sitzungen, YarnScope-Analysen leben im Prozess).
- Ein Release enthält beide Repos im committeten Stand + gebautes Frontend; der Server braucht nur Python.
- Teststufe ist der Laptop (`start_prod.ps1`); auf der VM schützt `Rollback.cmd`. Eine Test-Instanz gegen `dev` ginge weiterhin
  (`install.ps1 -Instance test -Port 8100`, dev ist in `ALLOWED_MODES` erlaubt), wird aber nicht genutzt.
- Die automatische YarnScope-Analyse macht nur der Server (`install.ps1` setzt sie für prod); `start_prod.ps1` auf dem Laptop
  hat sie seit 2026-11-29 nur noch mit `-AutoAnalyse`.

## Was die IT bereitstellen muss

1. **VM** Windows Server 2022, 4 Kerne, 16 GB RAM, 100 GB Platte; Nutzer als Admin mit Remotedesktop.
2. **Python 3.12** 64 bit, **für alle Benutzer** (`C:\Program Files\Python312`; im Benutzerprofil kann das Dienstkonto es nicht starten).
3. **Dienstkonto** z. B. `HEB\svc-tripplet` (Passwort läuft nicht ab, "Als Dienst anmelden"): Lesen + Schreiben auf
   `\\heb-fil-003\heberlein\Technik\TrippleT`, Lesen auf `\\heb-fil-003\heberlein\Technik\YarnScope\models`.
4. **Firewall:** VM -> 10.50.212.60:3306, Firmennetz -> VM:443.
5. **Ein DNS-Name** mit **Zertifikat** der Firmen-CA als PEM (`.crt` + `.key`).
6. **pypi.org** von der VM aus (oder Proxy).

## Erstinstallation (3 Handgriffe, Anleitung zum Durchklicken: `deploy/install_guide.html`)

1. PC: `deploy\make_setup.ps1` - baut das Release (Tests + Frontend) und stellt `C:\python\tripplet_releases\TrippleT-Setup\`
   zusammen: `Setup.cmd`, `setup.ps1`/`install.ps1`/`update.ps1`/`run_server.ps1` (aus dem Release), ZIP, `db_secrets.enc`,
   `secrets.enc`, `nssm.exe`/`caddy.exe` (einmalig nach `C:\python\tripplet_releases\tools\` legen). Das Zertifikat der IT
   dazulegen (bleibt beim Neu-Erstellen erhalten). Nie `db_secrets.json`.
2. Ordner per Remotedesktop auf die VM kopieren.
3. Doppelklick `Setup.cmd` (fragt nach Admin-Rechten). `setup.ps1` prüft zuerst alles und nennt alles Fehlende auf einmal
   (`-CheckOnly` = nur prüfen), fragt Adresse + Dienstkonto (gemerkt in `C:\TrippleTWeb\setup.json`), dann: Werkzeuge nach
   `tools\`, Zertifikat nach `certs\tripplet.crt/.key` (nur Admins/SYSTEM), Schlüssel nach `C:\ProgramData\TrippleT` **verschoben**
   (Admins/SYSTEM voll, Dienstkonto lesen), `install.ps1 -Instance prod -Port 8000` (Passwort im Windows-Fenster), `Caddyfile`
   geschrieben + geprüft + Dienst `Caddy`, Firewall-Regel "TrippleT HTTPS", Schlusstest `https://<Adresse>/api/health`,
   `C:\TrippleTWeb\Update.cmd` und `Rollback.cmd`. Darf beliebig oft neu laufen.

**Laufwerk H:** Der Dienst verbindet H: selbst (`TRIPPLET_MAP_DRIVE=H:=\\heb-fil-003\heberlein` in `web.env`, Rechte des
Dienstkontos). Neue Ablageorte über `TRIPPLET_DIR_*` (`db/file_roots.py`).

## Neue Version ausliefern

1. PC: `deploy\build_release.ps1`
2. ZIP nach `C:\TrippleTWeb\drop\` auf der VM kopieren.
3. Doppelklick `C:\TrippleTWeb\Update.cmd` = `update.ps1` ohne Argumente: einzige Instanz, neueste ZIP in `drop`
   (schon installiert -> nichts zu tun). Entpackt neben die alten, installiert geänderte Pakete, merkt die vorige Version,
   startet neu, wartet auf `/api/health`, behält 8 Releases.

Problem: `Rollback.cmd` (vorige Version in Sekunden). Übersicht: `C:\TrippleTWeb\scripts\update.ps1 -List`.
Neustart 10-20 s, am besten über Mittag/abends. Welche Version läuft: Tooltip auf "HEBERLEIN · WEB" oder `/api/health`.

## Entwickeln, ohne dass die Benutzer betroffen sind

Zwei Stufen (seit 2026-11-29 ohne Test-Instanz auf der VM):

| Stufe | Wo | Datenbank | Wer |
|---|---|---|---|
| 1. Entwickeln | dein PC, `start_dev.ps1` | `dev_local` (lokale Kopie) | du (+ Claude) |
| 2. Prüfen | dein Laptop, `start_prod.ps1` | `prod` | du |
| 3. Betrieb | VM, Instanz `prod` (`Update.cmd`) | `prod` | zuerst nur du, dann schrittweise alle |

- **Die Benutzer sehen nur, was du mit `Update.cmd` auf der VM auslieferst.** Was auf deinem PC passiert,
  auch Commits, ändert auf der VM nichts. Jedes Release bringt seine eigene Kopie von `tripplet_project` mit,
  deshalb wirkt auch eine Desktop-Änderung im gemeinsamen Code erst mit dem nächsten Web-Release.
- **Git:** `main` = Stand, der ausgeliefert werden kann. Grössere Arbeiten in einem Zweig
  (`feature/<name>`, in beiden Repos gleich benannt), erst nach dem Test auf `main` zusammenführen. Releases
  nur von `main` bauen. Beide Repos liegen seit 2026-11-14 zusätzlich auf privatem GitHub
  (`origin`, nach jedem Commit gepusht). Der Desktop-Teil (`tripplet_project`) arbeitet heute auf dem Zweig
  `ref-comparison` - `build_release.ps1` nimmt den committeten Stand des aktuellen Zweigs.
- **Dringende Korrektur (Hotfix):** von `main` aus korrigieren, Release bauen, auf dem Laptop prüfen, ausliefern.
  Ein Feature-Zweig, der noch nicht fertig ist, bleibt davon unberührt.
- **Datenbank-Änderungen sind der heikle Teil.** Desktop, Laptop und Web-Prod laufen eventuell gleichzeitig
  in verschiedenen Versionen auf derselben DB. Deshalb gilt:
  - Schemaänderungen nur **ergänzend**: neue Spalte mit Default, neue Tabelle, Spalte vergrössern.
  - Spalten umbenennen oder löschen erst, wenn keine alte Version sie mehr braucht.
  - Reihenfolge: erst `dev_local`, dann `dev`, dann `prod`, jeweils mit deiner Freigabe.
  - Das Release, das die neue Spalte nutzt, kommt erst nach der Schemaänderung auf prod.
- **Seit 2026-11-26 wird nur noch die Web-App weiterentwickelt** (siehe `CLAUDE.md`). Die Desktop-App bleibt,
  wie sie ist, und läuft parallel auf derselben DB. Die Web-Benutzer bekommen Änderungen mit dem nächsten Release.

## Wartung

- **Logs:** `C:\TrippleTWeb\instances\<name>\logs\service.log` (wird bei 10 MB rotiert).
- **Langsame Seiten finden:** Anfragen über 800 ms stehen im Log als `slow request <ms>: GET /api/... -> 200`
  (Schwelle `TRIPPLET_WEB_SLOW_MS` in `web.env`). Jede Antwort trägt ausserdem den Header `Server-Timing`
  (Browser: F12 → Netzwerk → Anfrage → Timing).
- **Dienst:** `Restart-Service TrippleTWeb-prod`. Der Dienst startet nach einem Absturz von selbst neu
  und läuft nach einem VM-Neustart automatisch wieder.
- **Zu sichern:**
  - `C:\ProgramData\TrippleT\`
  - `C:\TrippleTWeb\instances\*\web.env`
  - `C:\TrippleTWeb\instances\*\data\web_secret.key`
  - `C:\TrippleTWeb\certs\` (Zertifikat)

  Geht der Sitzungsschlüssel verloren, müssen sich alle neu anmelden, sonst passiert nichts. Alles andere
  lässt sich aus einem Release-ZIP neu aufbauen.
- **Temporäre Uploads** (TDMS Inspector bis 1 GB, Bildvergleich) liegen in `instances\<name>\data\tmp`
  und werden nach einem Tag gelöscht.

## Noch offen (Freigaben)

- `ConfigJSON` (Smart-Chart-Ansichten) auf dev/prod auf MEDIUMTEXT umstellen
  (`tools/smart_chart_views_migration.py`). Das ist optional.
- Firmen-Login (Windows-Anmeldung) später möglich. Bis dahin gilt die TrippleT-Anmeldung wie im Desktop.
