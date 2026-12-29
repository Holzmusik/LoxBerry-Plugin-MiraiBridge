# Changelog

Alle nennenswerten Änderungen an diesem Plugin werden hier festgehalten.

## [Unreleased] - 2026-12-30

### Fix
- **Bridge stürzte ab, wenn der Audioserver nicht erreichbar war** (z.B.
  während eines Audioserver-Updates): `AudioserverControlClient` löste bei
  einem WebSocket-Fehler ein `error`-Ereignis aus, auf das niemand hörte -
  Node beendet dann den ganzen Prozess, inklusive Miniserver- und
  Panel-Anbindung. Der Fehler wird weiterhin protokolliert, beendet die
  Bridge aber nicht mehr.

## [Unreleased] - 2026-12-29

### Added
- **Freie Weiterleitungen** (`cfg.custom_topics`, `bin/custom_topics.js`):
  einzelne MQTT-Topics direkt mit Loxone-UUIDs verbinden, in beide
  Richtungen — Ersatz für lox2mqtt bei Geräten mit fest einkompilierten
  Topics. Neue Karte "Freie Weiterleitungen" in den Einstellungen.

### Fix
- **Werte nach MQTT-Aussetzer**: Loxone-Zustände und Audiozonen-Status, die
  ohne Broker-Verbindung eintrafen, gingen verloren (am Broker blieb der
  alte retained-Wert stehen). Jetzt gemerkt und beim (Re-)Connect erneut
  publiziert.
- **Audiozone blieb nach Reconnect offline**: bei unveränderter (z.B.
  pausierter) Zone unterdrückte der Dedup in `audioserver.js` das
  Erst-Ereignis, `server/online` blieb auf `0`.
- **Kein Klartext-Rückfall mehr bei fehlendem CA-Zertifikat** (Regression
  aus beta.37): die Bridge baute dann eine unverschlüsselte Verbindung auf
  und schickte Benutzer/Passwort offen. Jetzt keine Broker-Verbindung, bis
  das Zertifikat da ist (Prüfung alle 30 s); die Miniserver-Verbindung
  läuft weiter.
- **"An Panel senden" und Netzwerk-Scan mit TLS**: `api.php` nutzte immer
  den Klartext-Port. Bei aktivem TLS jetzt TLS-Port und CA-Zertifikat.
- **Retained-Befehle**: ein retained `/cmd` (Loxone, Wallbox) oder `/set/`
  (Audio) wurde nach jedem Reconnect erneut ausgeführt — wird jetzt
  verworfen und geloggt.
- `send_topics`: Jalousie-Debug-Ausgabe meldete immer "nicht gefunden"
  (`$controls` war dort nicht gesetzt).
- **Babyfon-WSS-Zertifikat überlebt jetzt Updates**: `data/plugins/
  miraibridge/ssl/` wurde wie `mqtt-ca.crt` bei jedem Update gelöscht, die
  Bridge erzeugte ein neues selbstsigniertes Zertifikat und Browser/
  Babyfon-App zeigten erneut die Zertifikatswarnung. `preupgrade.sh`/
  `postroot.sh` sichern und restaurieren den Ordner jetzt mit.

## [Unreleased] - 2026-12-17

### Added
- **Wallbox/EV-Laden-Widget (Vorbereitung)**: neue, panel- und
  raumunabhängige Konfiguration für bis zu 3 Wallbox-Slots
  (`cfg.wallbox`), analog zu den bereits bestehenden "Globalen Werten"
  (Wetter) — keine Loxone-Raum-Zuordnung nötig, da Easee-/Polestar-Daten
  nicht aus der Loxone-Struktur stammen. Neue "Wallbox"-Karte in den
  Einstellungen (Easee-Charger-ID + Bezeichnung pro Slot, Polestar-
  Fahrzeug-IDs, optionales Fallback-Foto-Upload pro Slot).
- Automatische Fahrzeug-Zuordnung per Zeit-Korrelation: verbindet sich
  eine Wallbox UND wechselt innerhalb von 120s genau ein konfiguriertes
  Polestar-Fahrzeug auf "Stecker verbunden", wird die Zuordnung
  automatisch erkannt (kein Easee-API-Feld dafür vorhanden — recherchiert,
  siehe README). Bei Mehrdeutigkeit (z.B. beide Autos gleichzeitig)
  erfolgt bewusst KEINE automatische Zuordnung.
- Neuer Bild-Endpunkt `wallbox_image.php` — liefert das Foto des gerade
  zugeordneten Fahrzeugs (über den bereits gehärteten `cover_proxy.php`
  bezogen, keine doppelte SSRF-Schutzlogik) oder das hochgeladene
  Fallback-Bild.
- Neue Topics `mirai/wallbox/<1-3>/state/*` (Status) und
  `mirai/wallbox/<1-3>/cmd/*` (Start/Stop/Sonderladung) für die
  MiraiPanel-LCD-Firmware (siehe deren eigenen Änderungen).

**Hinweis:** Noch nicht auf Hardware getestet — dieser Build dient dem
ersten Funktionstest.

## [Unreleased] - 2026-12-15 (Nachtrag)

### Fix
- **Fataler Absturz nach Update bei aktiviertem MQTT-TLS**: LoxBerrys
  Installer löscht bei JEDEM Plugin-Update nicht nur `config/plugins/
  miraibridge/` (bereits seit längerem für `bridge.json` abgefangen),
  sondern auch `data/plugins/miraibridge/` - dort liegt das per Web-UI hochgeladene
  MQTT-CA-Zertifikat (`mqtt-ca.crt`). Fehlte es, stürzte bridge.js beim
  nächsten Start ungefangen ab, solange `cfg.mqtt.tls` aktiv war - die
  komplett MQTT-unabhängige Miniserver-Steuerung ging dabei mit unter. Auf
  Hardware beobachtet (Update auf beta.36). Fix: `preupgrade.sh` sichert
  jetzt auch `mqtt-ca.crt`, `postroot.sh` stellt sie wieder her (gleiches
  Schema wie für bridge.json). Zusätzlich: ein weiterhin fehlendes/nicht
  lesbares Zertifikat lässt die Bridge nicht mehr abstürzen, sondern nur
  noch die MQTT-Verbindung selbst fehlschlagen (laut geloggt) - Miniserver/
  Panels bleiben davon unberührt.

## [Unreleased] - 2026-12-15

### Added
- **Bridge-Überwachung für Loxone**: `mirai/bridge/status` (online/offline,
  retained, als MQTT-Last-Will gesetzt — der Broker setzt `offline` von
  selbst, sobald der Prozess stirbt oder die Verbindung abreißt) und
  `mirai/bridge/heartbeat` (Unix-Zeit, alle 60s, nicht retained), nach dem
  Vorbild des EaseeMQTT-Plugins. Der Herzschlag kommt bewusst nur, wenn
  zusätzlich zur Broker-Verbindung auch die Miniserver-WS-Verbindung
  authentifiziert ist (`loxAuthorized`) — ohne Miniserver ist die Bridge für
  Panels/Loxone ohnehin nutzlos, ein Herzschlag ohne diese Bedingung würde
  "alles ok" vortäuschen, obwohl z.B. nur der Pfad zum Miniserver tot ist.
  Siehe README.md, Abschnitt "Bridge-Überwachung in Loxone".

### Fix
- **Regression aus beta.34**: der SSRF-Filter in `cover_proxy.php` (siehe
  2026-12-03 weiter unten) blockierte fälschlich Sonn-Core-native
  Audio-Favoriten ohne externe Cover-URL - deren Cover kommt bei Design
  (`project_cover_decoder_architecture`) bewusst von Sonn Cores eigenem,
  lokalen Zonen-Endpunkt (`http://<audio-server-ip>:7090/api/v1/zones/
  <zone>/cover`), also einer LAN-Adresse. Auf Hardware beobachtet: Cover
  blieb leer, HTTP 400 im Panel-Log. Jetzt eine eng gefasste Ausnahme (nur
  Port 7090 + exaktes Pfad-Muster) statt einer pauschalen Sperre aller
  privaten Adressen - die eigentliche Schwachstelle (Port 17091, beliebiger
  Pfad) bleibt davon unberührt.

## [Unreleased] - 2026-12-09

### Security
- **SSRF in `cover_proxy.php` (KRITISCH)**: holte jede http(s)-URL ohne
  Ziel-Prüfung, auch `127.0.0.1` und jede LAN-Adresse - da der Endpunkt
  unauthentifiziert ist (`html/`, kein Login), konnte jeder im LAN darüber
  bridge.js' Zonen-Scan-Server (127.0.0.1:17091) erreichen und über
  `/setup-loxone-radio` eine eigene Ziel-IP einschleusen; die anschließende
  Authentifizierung sendet dorthin ein Miniserver-Admin-JWT, verschlüsselt
  mit einem vom Ziel selbst gelieferten Public Key - ein Angreifer mit dem
  passenden privaten Schlüssel kann es entschlüsseln. Fix: neue
  Ziel-Validierung (private/Loopback-Adressen blockiert, Redirects werden
  manuell mit erneuter Prüfung verfolgt statt automatisch, Quellbild-Größe
  wird vor dem Resize geprüft - Dekompressionsbomben-Schutz).
- **Fehlendes Token-Gate auf `127.0.0.1:17091`**: zusätzlich zur SSRF-Lücke
  oben jetzt ein Zufallstoken (`scan.token`, 0600), das bridge.js beim Start
  erzeugt und `/scan-zones`/`/setup-loxone-radio` verlangen; `api.php`
  (einziger legitimer Aufrufer) schickt es mit. Außerdem eine
  Host-Allowlist (nur RFC1918/`.local`) auf den `host`-Parameter und den
  bisher ungenutzten `?msno=`-Query-Override entfernt.
- **Stored XSS im Netzwerk-Scan**: Gerätename/-IP aus einem frei
  publizierbaren MQTT-Topic landeten per `innerHTML`-Template-String direkt
  im DOM, inklusive eines verwundbaren `onclick="...('${d.name}')"`-
  Attributs. Jetzt DOM-Konstruktion mit `textContent`/`addEventListener`
  (index.php) plus serverseitiger Denylist gefährlicher Zeichen (api.php).
- **CSRF auf allen `api.php`-Aktionen**: kein Origin-/Content-Type-Check -
  eine fremde Seite konnte per "simple request" (kein CORS-Preflight)
  Config ändern, Panels neu konfigurieren oder die Bridge neu starten
  (`bridge_restart` lief sogar über reinen GET, z.B. via `<img src>`).
  Jetzt zwingend `X-Requested-With: MiraiBridge` + striktes
  `application/json` bei POST.
- **MQTT-Broker-Passwort im Klartext geloggt** (`scan_panels`-Aktion) -
  jetzt nur noch Host/Port.
- **TLS für die eigene MQTT-Verbindung (opt-in)**: `bin/bridge.js` verband
  sich bisher immer per Klartext, egal was der Broker anbietet. Neu:
  `cfg.mqtt.tls`/`cfg.mqtt.caFile`/`cfg.mqtt.port` in `bridge.json` - ohne
  diese Einstellung bleibt alles wie bisher (reine Empfehlungs-Logzeile),
  mit `tls: true` verbindet sich die Bridge per TLS (`rejectUnauthorized`
  bleibt an). Dafür jetzt auch eine echte Web-UI (Einstellungen → MQTT
  Broker): TLS-Schalter, Port-Feld, CA-Zertifikat-Textfeld - keine
  SSH/Konsolen-Aktion auf dem LoxBerry mehr nötig. Das Zertifikat wird
  serverseitig (`api.php`) in eine feste Datei geschrieben, nie als Rohtext
  in `bridge.json` oder zurück an den Browser gegeben.

## [Unreleased] - 2026-12-04

### Added
- **"Best of Xmas"-Saisonsender** zur Liste der als Loxone-Radio-Favoriten
  einrichtbaren Sender (`bin/loxone_radio_setup.js`) hinzugefügt. Gefunden
  über `audio/cfg/getservicefolder/loxoneradio/0/50` gegen einen echten
  Loxone-Audioserver (neues Diagnose-Skript
  `dev/probe_loxoneradio_servicefolder.js`) - der Sender folgt, anders als
  die 13 Genre-Sender (`4U_<name>`), demselben "loxone_loxoneN"-Schema wie
  "Focus" und war daher nicht erratbar.

## [Unreleased] - 2026-12-03

### Fix
- **Cover-Bilder fehlten nach Sonn-Core-Dev-Update** (manche Favoriten UND
  der aktuell laufende Titel): Sonn Core liefert `coverurl`/`state.cover`
  seit einem Dev-Update manchmal über seinen eigenen Re-Proxy-Wrapper
  (`/imgcache/<id>/<base64-url>`), den nur Sonn Cores eigene Web-UI (mit
  Session) auflösen kann - unser anonymer Fetch in `cover_proxy.php` bekam
  dafür HTTP 502. `unwrapSonnCoreImgcache()` deckt das jetzt ab: dekodiert
  die eingebettete Original-URL (meist ein öffentlich erreichbares CDN) und
  nutzt die statt des Wrappers. War schon für Favoriten vorbereitet, fehlte
  aber beim aktuell laufenden Titel (`state.cover`) - dadurch blieb das
  Cover auch beim Abspielen leer. Zusätzlich die Decodierung robuster
  gemacht: `=`-Padding am Ende des base64-Strings wurde bisher
  abgeschnitten, was nur bei bestimmten URL-Längen zuschlug - erklärt,
  warum nur EINIGE Cover betroffen waren, nicht alle.
- **Regression aus beta.27**: die Payload-Prüfung für Panel→Loxone-Befehle
  (`CMD_VALUE_RE`, siehe Sicherheitsreview 2026-11-27) verbot JEDEN
  Schrägstrich im Wert - LightControllerV2s eigenes, legitimes
  Kommandoformat für Szenen (`changeTo/<sceneNr>`) wurde dadurch komplett
  blockiert, lautlos verworfen (nur im Bridge-Log sichtbar: "Payload
  enthält ungültige Zeichen"). Betraf Licht An/Aus UND die Szenenauswahl
  im Panel-Overlay gleichermaßen (beide nutzen `changeTo/<n>`), nicht aber
  Status-Feedback (andere Richtung, ungeprüft). Jetzt explizit genau ein
  zusätzliches "Wort/Zahl"-Segment erlaubt statt generell jeden
  Schrägstrich zu verbieten - ein injizierter zweiter UUID-Pfad bleibt
  weiterhin blockiert (UUIDs sind keine reinen Ziffern).

## [Unreleased] - 2026-11-28

### Fix
- **Regression aus beta.26**: die neue Panel→Loxone-Allowlist (siehe unten)
  enthielt nur die Control-UUIDs selbst - Jalousie Hoch/Runter sowie
  Hardware-Tasten (`hw_keys`) und Sensor-Ziele (`sensor_targets`) adressieren
  aber eigene UUIDs (states.up/down, bzw. eigene panel-Felder außerhalb von
  `controls`), die nicht in dieser Allowlist steckten — echte Jalousie-
  Befehle wären damit verworfen worden. `buildCommandAllowlist()` baut jetzt
  dieselbe states+subControls-Traversierung wie `buildStateFilter()` und
  wird wie dieser bei jeder Struktur-Aktualisierung neu aufgebaut (statt
  einmalig nur aus `cfg`), plus `hw_keys`/`sensor_targets`.

## [Unreleased] - 2026-11-27

### Security
- **Babyfon-WSS-Proxy (`bin/bridge.js`)**: der WebSocket-Pfad (`/babyfon`,
  öffentlich auf Port 8443 erreichbar) prüfte den Ziel-Host `panel=` gar
  nicht — nur der separate HTTP-Config-Pfad tat das. Zusätzlich hatte die
  Allowlist-Regex keinen Endanker, sodass ein Hostname wie
  `192.168.evil.com` als private IP durchgerutscht wäre. Der Proxy ließ
  sich damit als SSRF-Relais gegen beliebige Hosts im Internet missbrauchen.
  Jetzt für beide Pfade dieselbe Prüfung (`net.isIP()` + verankerte
  RFC1918-Regex).
- **Panel → Loxone ohne Allowlist (`bin/bridge.js`)**: jeder MQTT-Client am
  Broker konnte über `mirai/lox/<serial>/<uuid>/cmd` JEDE Loxone-UUID mit
  den vollen Admin-Rechten der Bridge-Verbindung schalten — es gab keine
  Prüfung, ob die UUID überhaupt zu einem konfigurierten Panel gehört. Jetzt
  nur noch UUIDs erlaubt, die als Control (oder `sleep_cmd_uuid`) eines
  Panels in `bridge.json` konfiguriert sind; zusätzlich wird der
  Befehls-Payload auf "kein `/`, kein Leerraum" geprüft (verhindert
  Pfad-Injektion ins Loxone-Kommando).
- **`webfrontend/html/raw_test.php` entfernt**: temporäres Diagnose-Skript
  ohne Login, war nur zum Testen des Apache/PHP-Schreibverhaltens gedacht.
- **`cover_proxy.php`**: `w`/`h` auf max. 800px begrenzt (vorher unbegrenzt
  → `imagecreatetruecolor()` mit absichtlich riesigen Werten war ein
  Speicher-DoS), Download jetzt auf 4 MB begrenzt (vorher unbegrenzt in den
  Speicher gelesen), temporäre Debug-Header (`X-Debug-*`) und das
  zugehörige verbose `error_log` je Request entfernt.

### Aufräumen
- `bin/audioserver_probe.js` (Einmal-Testskript, kein Teil von bridge.js)
  nach `dev/` verschoben, passend zu den übrigen Probe-/Testskripten dort.

## [Unreleased] - 2026-11-20

### Fix
- **Zonenname im Audio-Overlay fiel nach kurzer Zeit wieder leer aus**:
  `bin/bridge.js` publizierte den Zonennamen (`<Zone>/name`, z.B.
  "Esszimmer") bisher bei jedem Zone-Event neu, sobald sich `state.name`
  gegenüber dem zuletzt publizierten Wert unterschied. Sonn Core schickt
  `name` aber offenbar nur im ERSTEN Zone-Event nach dem Verbinden als
  volle Momentaufnahme — die späteren Sekunden-Ticks ("Spielzeit senden")
  sind Deltas ohne `name`-Feld (`state.name` dann `""`). Das wurde als
  "Änderung" gewertet und hat den korrekten retained-Wert sofort wieder
  mit einem leeren String überschrieben — nur das kurze Fenster direkt
  nach einem Bridge-Neustart (vor dem nächsten Tick) zeigte den richtigen
  Namen, danach blieb der Header im Audio-Overlay leer UND die
  Radio/Bibliothek-Erkennung der Firmware (vergleicht Sender- gegen
  Zonennamen) lief fälschlich auf Basis eines leeren Zonennamens.
  Publiziert jetzt nur noch, wenn `state.name` wirklich etwas enthält —
  ein leerer Tick behält den zuletzt bekannten Namen.

## [Unreleased] - 2026-11-19 (3)

### Fix
- **Raumfavoriten fielen nach einem WS-Verbindungsabbruch dauerhaft aus**:
  `bin/bridge.js` holte sich den authentifizierten Audioserver-Client
  (`AudioserverControlClient`) bisher nur EINMAL beim Bridge-Start und hielt
  diese Referenz für die gesamte Laufzeit fest. Fiel die WS-Verbindung zur
  Box irgendwann weg (Boxneustart, Netz-Hänger), sprang `authenticated` auf
  `false`, aber `authFailReason` blieb für immer auf seinem ursprünglichen
  `null` stehen (die erste Anmeldung war ja erfolgreich) — auf Hardware
  beobachtet als wiederkehrendes "Box unterstützt secure/authenticate nicht
  (null)" alle `FAVORITES_REFRESH_MS` (10 Min), bis die Bridge komplett neu
  gestartet wurde. Die Registry (`getAudioserverControlClient`) ersetzt
  einen geschlossenen Client eigentlich automatisch — das griff aber nie,
  weil niemand sie nach dem Start erneut aufgerufen hat. `getCtrl()` holt
  den Client jetzt bei jedem Zugriff (Favoriten-Refresh UND "favorite"-
  Kommando) frisch aus der Registry, damit das vorgesehene Self-Healing
  auch tatsächlich zum Tragen kommt.

## [Unreleased] - 2026-11-19 (2)

### Fix
- **Loxone-Radio-Sender spielten fast nie**: `loxone_radio_setup.js` legte die
  13 kuratierten Sender bisher mit der umleitenden `play.cgi?stream=<mount>`-
  URL an (liefert nur einen 302-Redirect) — Sonn Cores Stream-Client folgt
  dem offenbar nicht zuverlässig. Zeigt jetzt direkt auf die aufgelöste
  `https://de.streampal.net/streams/mounts/<mount>`-URL (sofort HTTP 200/
  audio-mpeg, kein Redirect mehr). Betrifft nur NEU eingerichtete Sender —
  bereits angelegte müssen in Sonn Core gelöscht und per "Sender
  einrichten"-Button neu angelegt werden.

## [Unreleased] - 2026-11-19

### Fix
- **Bridge erholt sich jetzt selbst nach einem Miniserver-Neustart ohne
  Struktur-Antwort**: Bleibt nach erfolgreicher Authentifizierung die
  LoxAPP3.json-Struktur aus (30s-Watchdog), erzwang das bisher nur eine
  Log-Zeile — die Bridge lief mit leerem State-Filter weiter und verwarf
  danach JEDE Sensor-/Zustandsmeldung, bis sie manuell neu gestartet wurde.
  Der Watchdog ruft jetzt `loxApi.close()` auf, was den bibliothekseigenen
  Reconnect-Zyklus sauber auslöst (kein Prozess-Neustart nötig).

## [Unreleased] - 2026-10-16 (2)

### Fix
- **Lichtfarbe-Auswahl korrigiert**: `api.php` bevorzugte bisher die
  "masterColor"-Subcontrol eines `LightControllerV2` — auf Hardware
  verifiziert liefert die aber KEINE Live-Updates (reine "wende Farbe auf
  alle Kreise an"-Steuerung, kein Spiegel der tatsächlichen Kreis-Farbe).
  Bevorzugt jetzt den ersten einzelnen Farbkreis (meldet live), "masterColor"
  nur noch als Notlösung falls kein einzelner Kreis existiert.

## [Unreleased] - 2026-10-16

### Neu
- **Lichtfarbe im Panel sichtbar**: `api.php` sucht in `LightControllerV2`-
  Subcontrols jetzt nach einer `ColorPickerV2` (bevorzugt "masterColor",
  sonst der erste gefundene Farbkreis/Spot) und mappt deren `color`-State auf
  das neue Topic `t_light_color`. Vorher wurden nur Szenen und Master-
  Helligkeit übertragen. Benötigt MiraiPanel-LCD-Firmware ≥ 1.1.9 (parst den
  Loxone-Farbwert und zeigt einen Farb-Punkt im Licht-Widget).

## [Unreleased] - 2026-09-29 (3)

### Sonstiges
- Hinweistext im "Experimentell"-Kasten (Loxone-Radio für Sonn Core) gekürzt.

## [Unreleased] - 2026-09-29 (2)

### Sonstiges
- **Loxone-Radio-Setup-Button verschoben + abgesichert**: aus dem
  Panel-Editor (den jeder Nutzer beim Audiozonen-Einrichten sieht) in einen
  eigenen "Experimentell"-Bereich der Einstellungen verschoben, plus
  Bestätigungsdialog vor der Ausführung. Grund: der Sender-Zugang
  (streampal.net `/play.cgi` ohne `/auth/`-Präfix) ist von Loxone/Streampal
  nicht offiziell freigegeben (siehe unten) — soll nicht versehentlich von
  Nutzern angeklickt werden, die nur eine Audio-Zone konfigurieren wollten.

## [Unreleased] - 2026-09-29

### Neu (Bridge)
- **Loxone-Radio-Sender für Sonn Core** (experimentell, siehe Hinweis oben):
  neuer Button "Sender einrichten" legt die 13 kuratierten Loxone-Radio-
  Sender einmalig zentral als "Eigene Streams" bei Sonn Core an
  (`bin/loxone_radio_setup.js`, nativer `audio/cfg/radios/add`-Befehl mit
  Base64url-JSON-Payload für Name/URL/Cover-Art). Nur für Sonn Core relevant
  — ein echter Loxone Audioserver hat diese Sender bereits über seinen
  eigenen, zertifikatsgeschützten Zugang. Idempotent (prüft vorher
  `audio/cfg/getradios`, überspringt bereits vorhandene Sender) — beliebig
  oft klickbar, z.B. nach einer Sonn-Core-Neuinstallation. Nutzt den
  bestehenden authentifizierten Steuerkanal (`audioserver_auth.js`) und
  dasselbe lokale-HTTP-Server/Web-UI-Muster wie der bestehende
  "Zonen suchen"-Button.

## [Unreleased] - 2026-09-28

### Neu (Bridge)
- **Echter Loxone-Audioserver V2 jetzt vollwertig unterstützt** (bisher nur
  Sonn Core): neuer authentifizierter Steuerkanal (`bin/audioserver_auth.js`,
  `bin/miniserver_jwt.js`) implementiert den `secure/authenticate`-Handshake
  gegen Port 7091 (`audio/cfg/getkey/full` + Miniserver-JWT via
  `jdev/sys/getjwt`, Permission 2). Auf Hardware verifiziert gegen einen
  echten Audioserver UND Sonn Core — beide unterstützen den Handshake
  identisch. Ohne passenden Miniserver oder falls die Box `secure/
  authenticate` nicht unterstützt, bleibt die bisherige unauthentifizierte
  Zustands-Anzeige unverändert nutzbar (reiner Fallback, kein Funktionsverlust).
- **Raumfavoriten**: werden alle 10 Min. (und auf Anfrage sofort) per
  `getroomfavs` abgefragt und retained auf `<Zone>/favorites` publiziert.
  Neue Kommando-Topics `<Zone>/set/favorite` (abspielen, generischer
  `roomfav/play`-Befehl, funktioniert für alle Favoriten-Typen) und
  `<Zone>/set/favorites_refresh` (sofortiges Update anfordern — für die
  Firmware beim Öffnen des Favoriten-Overlays).
- Neues optionales Panel-Feld `audioserver_msno` (`bridge.json`) für den
  Fall, dass die Audioserver-Box einen anderen Miniserver braucht als der
  Rest der Bridge (`loxone.msno`) — Standard-Fallback deckt den üblichen
  Ein-Miniserver-Fall ohne Config-Änderung ab.

### Fix (Bridge)
- Mehrere Zonen auf derselben Audioserver-Box teilten sich beim
  gleichzeitigen Abfragen der Favoriten eine Antwort (Cross-Talk: die erste
  ankommende Antwort löste alle wartenden Anfragen auf, unabhängig davon
  für welche Zone sie bestimmt war). Anfragen auf einer geteilten Verbindung
  laufen jetzt strikt serialisiert.
- Connect-Timeout für den neuen Steuerkanal ergänzt (hing zuvor unbegrenzt,
  wenn die Box nicht erreichbar war).

## [Unreleased] - 2026-09-22 (3)

### Sonstiges
- **Repo umbenannt**: `LoxBerry-Plugin-MiraiPanel` → `LoxBerry-Plugin-MiraiBridge`
  (passend zum tatsächlichen Plugin-Namen `TITLE=MiraiBridge`, klarer
  abgegrenzt von den MiraiPanel-Firmware-/Hardware-Repos). `plugin.cfg`/
  `release.cfg`/`prerelease.cfg` auf die neuen URLs umgestellt.

## [Unreleased] - 2026-09-22 (2)

### Fix (Bridge)
- **Log-Zeitstempel zeigten UTC statt Lokalzeit** — `toISOString()` gibt
  immer UTC zurück, unabhängig von der System-Zeitzone. Jetzt über die
  Date-Getter (`getHours()` etc.) formatiert, die die System-Zeitzone des
  LoxBerry verwenden (Europe/Berlin inkl. Sommerzeit).

## [Unreleased] - 2026-09-22

### Bugfix (Bridge)
- **`Cannot read properties of undefined (reading 'prepare_secure_command')`
  bei jedem Reconnect nach Miniserver-Reboot** — `sendToLoxone()` prüfte vor
  dem Senden `loxApi.is_connected()`, das in `node-lox-ws-api` nur
  `this.connection !== undefined` (Transport-Ebene) bedeutet. Nach jedem
  (Re-)Connect steht die WebSocket-Verbindung aber schon, bevor der
  asynchrone Auth-Handshake (`this._auth`, von `send_command()` benötigt)
  neu aufgebaut ist — in diesem Fenster war `is_connected()` schon `true`,
  `this._auth` aber noch `undefined`. Jetzt wird stattdessen `loxAuthorized`
  geprüft (exakt auf das `authorized`-Event getaktet), Befehle in diesem
  Fenster werden sauber verworfen statt einen Fehler zu werfen. Auf
  Hardware reproduziert bei einem echten Miniserver-Reboot (Log vom
  2026-09-22).

## [Unreleased] - 2026-09-21

### Bugfix (Bridge)
- **Veraltete Daten nach Miniserver-Ausfall beim Bridge-Start** — war der
  Miniserver beim Start nicht erreichbar (`LoxAPP3.json nicht erreichbar:
  ECONNREFUSED`), blieb der State-Filter dauerhaft leer und `publishState()`
  verwarf alle Werte, obwohl der WebSocket später authentifiziert war. Zusätzlich
  fiel die Seriennummer auf `msno` zurück (falsches Topic-Präfix `mirai/lox/1/…`).
  Jetzt: Struktur wird bei jedem `get_structure_file`-Event des WebSockets neu
  übernommen (Filter, Seriennummer, Cmd-Abo), mit Cache-Fallback
  (`lox_structure.json`) für den Start.
- **Reconnect-Schleife ohne Pause** — `node-lox-ws-api` initialisiert
  `_reconnect_time` nie (→ 0 ms); jetzt explizit 5 s.
- `fetchLoxStructure()`: Timeout (10 s) + HTTP-Statuscheck.
- Watchdog: `[lox] Authentifiziert, aber keine Struktur erhalten` als Error.
- Zeitstempel in allen Log-Zeilen; kein "Unerwartetes Topic"-Rauschen mehr für
  `mirai/audio/…`.

## [Unreleased] - 2026-07-16

### Neu (MiraiPanel-LCD + Plugin)
- **Heizung als Pool-Widget (2 Instanzen)** — zweite Runde nach Jalousie:
  `content_heating` aufgeteilt in `content_heating1` (Standard, Seite 2)
  und `content_heating2` (geparkt, erst nach Plugin-Zuweisung sichtbar).
  Ablage als kompaktes Blob `Layout_JSON_Heating` (60 Bytes) statt
  JSON-Blob — identisches Muster wie `Layout_JSON_Blinds`.
  Firmware: `update_heating_display` parametrisiert (`n: int`), Dispatch-
  und Subscribe-Blöcke als 2-Instanzen-Schleife.
- **Struct-Globals `HeatingCache`** (`custom-components/pool_types.h`) —
  ein Global pro Instanz (`cache_Heat_1`, `cache_Heat_2`) statt 7 Einzel-
  Globals, hält actual/target/active/override_reason/window/comfort/
  active_mode/override_end_str.
- **Bugfix `t_heat_window`** — `Topic_Heat_OpenWindow` (Fenster-offen-Signal)
  wurde zwar im Dispatch verarbeitet, fehlte aber in `topic_fields()` (Firmware)
  und `build_topics()` (Plugin). Jetzt vollständig konfigurierbar (Alias
  `t_heat_window` + `t_heat_window_1/2` in der Firmware,
  aus `$states['openWindow']` im Plugin).
- Plugin `index.php`: `content_heating` → `content_heating1/2` in WIDGETS
  und CTRL_TYPES, `heatingCount`-Zähler analog `blindsCount`,
  Legacy-Migration `content_heating` → `content_heating1`.
- Web-UI `index.html`: Heizungs-Konfiguration mit 2. Instanz-Block
  (Progressive Disclosure), `LAYOUT_WIDGETS`/`LAYOUT_SIZES` aktualisiert,
  `renderHeatingStatus()` mit dynamischen Instanz-Karten.
- **Licht als Pool-Widget (2 Instanzen)** — dritte Runde, gleiches Muster
  wie Heizung: `content_light` aufgeteilt in `content_light1` (Standard,
  Seite 1) und `content_light2` (geparkt). Ablage als kompaktes Blob
  `Layout_JSON_Light`. Struct-Global `LightCache`
  (`custom-components/pool_types.h`) fasst `mood_id`/`master_value`/
  `last_on_id`/`mood_json` (inkl. Szenenliste als `std::string`-Feld) zu
  einem Global pro Instanz zusammen (`cache_Light_1`, `cache_Light_2`).
  - **Szenen-Overlay bleibt bewusst einmalig** (nicht pro Instanz
    dupliziert) — neues UI-Zustands-Global `cache_LightScenesInstance`
    merkt sich, welche Instanz "Szenen" gedrückt hat, damit die 5
    gemeinsamen Szenen-Buttons das richtige `Topic_Light_CMD_N`
    ansprechen. `open_light_scenes`-Script dafür parametrisiert (`n: int`).
  - Firmware: `update_light_display` parametrisiert, Dispatch- und
    Subscribe-Blöcke als 2-Instanzen-Schleife (Batch 3 + 3b).
  - Beim Umbau gefunden und mitbehoben: ein verwaister, handgeschriebener
    `content_light`-Eintrag im `layout/set`-MQTT-Handler
    (`modules/mqtt_router.yaml`), der nicht über den generischen
    `layout_widgets()`-Mechanismus lief und beim Pool-Umbau sonst
    übersehen worden wäre (führte zu `esphome config`-Fehlern wegen
    gelöschter `layout_light_*`-Globals — sofort aufgefallen und behoben).
  - Plugin `index.php`: `content_light` → `content_light1/2` in WIDGETS
    und CTRL_TYPES, `lightCount`-Zähler analog `heatingCount`,
    Legacy-Migration `content_light` → `content_light1`.
  - Plugin `api.php`: `LightControllerV2`-Case auf `$lightNums`-Lookup +
    Alias-Suffix-Muster umgestellt (analog `$heatingNums`), inkl. der
    Subcontrol-Suche für Master-Helligkeit pro Instanz.
  - Web-UI `index.html`: Licht-Konfiguration mit 2. Instanz-Block,
    `LAYOUT_WIDGETS`/`LAYOUT_SIZES` aktualisiert, der bisher inline in
    `applyStatus()` stehende Licht-Status-Code in eine eigene
    `renderLightStatus()`-Funktion mit dynamischen Instanz-Karten
    extrahiert (gleiches Muster wie `renderHeatingStatus`).
- **Schalter als Pool-Widget (3 → 9 Instanzen)** — vierte und letzte Runde
  dieser Reihe. Anders als Blinds/Heizung/Licht war Schalter schon
  *teilweise* pool-artig (Plugin-UI konnte schon 3 Slots automatisch
  zuweisen), die Firmware nutzte aber noch 3 fest kopierte LVGL-Blöcke +
  Einzel-Layout-Globals statt des Pool-Mechanismus — jetzt vollständig
  vereinheitlicht.
  - **Layout-Design geklärt statt neu erfunden**: 9 Schalter passen als
    3×3-Raster auf eine Seite, weil 3 gestapelte Schalter-Kacheln (je
    ~100 px) schon heute zusammen die Höhe eines Audio_small-/Heizungs-
    Blocks (~324 px) ergeben — kein neues Kompakt-Widget nötig, einfach
    das bestehende Schalter-Kachel-Design 9× wiederholen. **Instanz 1-3
    bleiben an ihrer heutigen Position (Seite 1) als Default** —
    Bestandsverhalten unverändert, Instanz 4-9 starten geparkt bis der
    Nutzer sie zuweist/platziert.
  - **Themen-Nummerierung bewusst NICHT auf `_1".."_9"` umgestellt**:
    `Topic_SW_9_STATUS/CMD` (Instanz 1) bis `Topic_SW_17_STATUS/CMD`
    (Instanz 9) setzen einfach die schon bestehende absolute Nummerierung
    fort (`Topic_SW_1..8` = 8 Hardware-Tasten, unabhängige Sache).
    Dadurch bleiben die Config-Keys (`t_sw9_status` usw.) für Instanz 1-3
    unverändert — keine Alias-Migration nötig, im Gegensatz zu
    Blinds/Heizung/Licht (dort war der Suffix vorher kein Instanz-Index).
  - Kein Struct-Cache nötig (anders als Heizung/Licht) — der An/Aus-
    Zustand wird direkt auf das LVGL-switch-Objekt angewendet, nie
    zwischengespeichert.
  - Firmware: Dispatch-Block als 9-Instanzen-Schleife (`mqtt_router.yaml`),
    neuer `Layout_JSON_Switch`-Blob, `pool_widget_defaults()` um 9
    Einträge erweitert. Beim Umbau erneut gefunden und mitbehoben: ein
    verwaister, handgeschriebener `content_switch1/2/3`-Block im
    `layout/set`-Handler (gleiche Art Fund wie bei Heizung/Licht zuvor).
  - Plugin `index.php`/`api.php`: `WIDGETS`/`swNames`/`$swNums` von 3 auf
    9 Einträge erweitert (Themen-Offset 9-17 statt 9-11).
  - Web-UI `index.html`: Konfiguration mit Instanz 4-9 als Progressive
    Disclosure (`switchRevealConfigured`/`switchAddInstance`),
    `LAYOUT_WIDGETS`/`LAYOUT_SIZES` um Instanz 4-9 erweitert. Kein neuer
    Status-Bereich (Schalter hatten nie einen — bewusst nicht neu
    eingeführt, außerhalb des Umbau-Umfangs).
  - **Damit ist die Pool-Widget-Rollout-Reihe abgeschlossen**: Jalousie
    (4x) → Heizung (2x) → Licht (2x) → Schalter (9x), alle nach demselben
    Muster.
  - **Nachzügler: editierbare Schalter-Bezeichnung** — `lbl_SW1-9` zeigte
    bisher nur generische Platzhalter ("Schalter 1" usw.) statt des
    echten Loxone-Controlnamens. Neues Topic-Feld `t_sw{9..17}_label`
    (Firmware: `Topic_SW_{9..17}_LABEL`, gleicher Mechanismus wie jedes
    andere Topic-Feld) wird beim Loxone-Scan aus `ctrl['name']` befüllt
    (`api.php`) und ist zusätzlich direkt über die Geräte-Weboberfläche
    editierbar. Neues Boot-Script `apply_switch_labels` überträgt den
    Wert nach `apply_layout` auf die LVGL-Labels (leerer Wert lässt den
    kompilierten Default stehen).

## [Unreleased] - 2026-07-10

### Neu (MiraiPanel-LCD, Firmware + Plugin)
- **Neue Wetter-Seite** (bisher leerer Platzhalter "Seite 3", jetzt
  `content_weather`) — aktuelle Bedingungen (großes Icon, Temperatur,
  Beschreibung, gefühlte Temperatur/Feuchte/Wind) plus 3-Tage-Vorhersage
  (Hoch/Tief/Icon/Wochentag je Tag).
  - **Datenquelle: [Weather4Lox](https://github.com/Jan21493/LoxBerry-Plugin-Weather4Lox)**,
    direkt per MQTT — kein Umweg über Loxone-Virtueingänge nötig.
    Weather4Lox published bereits retained Flach-Topics auf denselben
    LoxBerry-MQTT-Broker, den MiraiBridge auch nutzt (Präfix z. B. `w4lx`,
    in Weather4Lox unter SERVER.TOPIC einstellbar). Voraussetzung: Weather4Lox
    muss so konfiguriert sein, dass mindestens die Tagesvorhersage für
    heute/morgen/übermorgen an MQTT gesendet wird.
  - Nur EIN neues Konfigurationsfeld nötig (Wetter-MQTT-Präfix) statt einer
    ganzen Themen-Liste — Weather4Lox' Topic-Suffixe sind fest, anders als
    bei Loxone-Controls mit zufälligen UUIDs pro Installation.
  - **Icons**: echte Bitmaps (`icons/weather/*.png`, 28 Dateien, lokal im
    Firmware-Repo) statt Font-Glyphen — Lox-Icons.ttf hat keine
    brauchbaren Wettersymbole. Icons stammen aus Weather4Lox' "color"-Set
    (Apache-2.0-Repo, Herkunft/Zuordnung siehe `icons/weather/README.md`).
    Tag/Nacht-Auswahl aus Weather4Lox' eigenen Sonnenauf-/-untergangszeiten
    (`cur_sun_r`/`cur_sun_s`) gegen die geräteeigene SNTP-Uhr — bewusst
    nicht aus dem UI-Theme abgeleitet, da das manuell überschrieben/
    Lux-gesteuert sein kann.
  - Kein neuer Pool-Mechanismus: die Wetter-Seite bleibt im bestehenden
    Layout-Editor frei auf jede der 6 Seiten platzierbar (wie bisher schon
    bei "Seite 3"), nur umbenannt und mit echtem Inhalt gefüllt.
  - **Redesign nach erstem Live-Test auf echter Hardware:**
    - Fix: zwei Trennzeichen im Statustext ("Gefühlt · Feuchte · Wind")
      erschienen als leere Quadrate — `font_24` enthält kein Mittelpunkt-
      Zeichen (`·`, U+00B7). Ersetzt durch `•` (U+2022, bereits im
      Font-Glyphsatz, gleiches Zeichen wie in der Audio-Anzeige) und
      gleich zu 3 eigenen Stat-Spalten (Gefühlt/Feuchte/Wind) umgebaut —
      robuster als ein Fließtext mit Trennzeichen.
    - Volle Höhennutzung: die Seite füllte vorher nur ca. die Hälfte der
      992px (Inhalt endete bei ~y:580). Neuer Inhalt: Tageshoch/-tief
      ("Heute Max/Min") im Hero, Temperaturverlauf-Chart, vergrößerte
      Ausblick-Karten.
    - **Neuer Temperaturverlauf**: dünne Linie in der Geräte-Akzentfarbe
      (`theme_accent`) über die nächsten 24 Std, 8 Stützpunkte im
      3h-Raster (`hfc0,3,6,9,12,15,18,21_tt`, Weather4Lox' Stunden-
      vorhersage, bisher ungenutzt). Technisch analog zum bestehenden
      `draw_clock`-Canvas-Muster (`lv_canvas_init_layer` + `lv_draw_line`).
      Hinweis: die Punkte sind relativ "ab jetzt", nicht kalendertagfix
      Mitternacht–Mitternacht.
    - **Niederschlag ergänzt**: Weather4Lox liefert Regenwahrscheinlichkeit
      im selben Muster wie Temperatur (`cur_pop`, `dfc{N}_pop`,
      `hfc{N}_pop`, verifiziert in `datatoloxone.pl`). Als schmale blaue
      Balken unter der Temperaturlinie (gleiche 8 Stundenpunkte) sowie als
      Prozentwert auf den Ausblick-Karten (gedimmt, ab ca. 40% blau
      hervorgehoben). `_prec`/`_snow` (mm-Mengen) bleiben vorerst ungenutzt.
    - **"Heute"-Karte entfernt**: war redundant zum Hero (der zeigt bereits
      die aktuellen Bedingungen). Tageshoch/-tief wandert stattdessen in
      den Hero, die 3 Ausblick-Karten zeigen jetzt einen echten Ausblick
      auf 3 kommende Tage (`dfc1`/`dfc2`/`dfc3` statt `dfc0`/`dfc1`/`dfc2`
      — ein Tag mehr Daten als ursprünglich geplant).
- **Jalousie ist jetzt ein Pool-Widget (bis zu 4 Instanzen pro Panel).**
  Bisher war pro Panel genau 1 Jalousie-Widget fest verdrahtet — nicht jeder
  Raum ist aber gleich (ein Raum kann mehrere Fenster/Jalousien haben).
  Pilot für ein größeres Vorhaben: künftig sollen auch Licht (2x), Schalter
  (9x) und Heizung (2x) als konfigurierbare Pools folgen, nach demselben
  Muster.
  - Firmware: `content_blinds1..4` als parametrisiertes LVGL-Template
    (`modules/blinds_template.yaml`), analog zu den Touch-Tasten. Instanz 1
    verhält sich wie bisher (sichtbar, gleiche Position), Instanzen 2-4
    starten versteckt, bis sie zugewiesen/platziert werden.
  - MQTT-Topics jetzt indiziert (`t_blinds_pos_1`.."_4" etc.) — die alten
    unsuffixierten Felder bleiben zusätzlich als Alias für Instanz 1
    bestehen (Bestandskompatibilität, siehe Hinweise unten).
  - **Kein Cross-Talk zwischen Instanzen**: jede Instanz hat ihr eigenes
    Loxone-Control → eigenen MQTT-Topic-String, exakter Abgleich pro
    Instanz in beide Richtungen (Panel↔Loxone).
  - Layout-Speicherung für Pool-Widgets auf einen einzigen JSON-Blob
    (`Layout_JSON`-Global) umgestellt statt weiterer Einzel-Globals pro
    Widget — skaliert besser für die künftig weiteren Pool-Familien.
  - Seitenanzahl von 3 auf 6 erhöht (3 neue leere Pool-Seiten), damit für
    mehrere volle Jalousie-Widgets Platz ist. Die Fußzeilen-Punkte bleiben
    bewusst bei 3 (gefensterter Indikator: erste/mittlere/letzte Seite statt
    1:1-Zuordnung) — leere Seiten werden aus der Vor-/Zurück-Navigation
    automatisch ausgeblendet.
  - Plugin: Raum-Zuordnung erkennt mehrere Jalousie-Controls pro Raum und
    weist sie automatisch `content_blinds1..4` zu (wie bisher schon bei
    mehreren Schaltern), manuell im Formular korrigierbar.
- **Mehrstufiges Meldungs-Overlay am Display** (Info/Warnung/Fehler, Icon +
  Text) — Auslöser war ein I2C-Bus-Lockup auf `bus_b` (ToF-Sensor fiel aus,
  Display wachte danach nie wieder auf, ohne dass am Gerät etwas davon
  sichtbar war).
  - Neues LVGL-Overlay (`modules/lvgl_ui.yaml`, `notify_overlay`) — gleiches
    Bedienmuster wie das bestehende Audio-Overlay (Schließen-Button oben
    rechts), zeigt Icon (Lox-Icons-Codepoints U+EA2C/U+EAB0/U+E908 für
    Info/Warnung/Fehler) + Text zentriert.
  - Zwei Quellen: **geräteinterne Fehlererkennung** (neuer 30s-Health-Check
    in `MiraiPanel.yaml` — prüft alle `bus_b`-Sensoren via ESPHomes
    `is_failed()`, den neuen Touch-Treiber via `TouchDriver::is_healthy()`
    sowie Ethernet-/MQTT-Verbindung, flankengetriggert) und **externe
    Meldungen von Loxone per MQTT** (neuer Topic `Topic_Notify_Cmd`,
    JSON-Payload `{"level":...,"text":...}`, `{"clear":true}` zum
    Zurücknehmen).
  - Ungelesene Meldungen bleiben nach dem automatischen 20s-Timeout gemerkt
    und erscheinen beim nächsten Aufwachen (Touch/Näherung) erneut — läuft
    zentral über `screensaver_dismiss`, keine der ~12 Wake-Trigger-Stellen
    musste einzeln angepasst werden. Bewusst kein Dauerblockieren des
    Bildschirmschoners (Burn-in-Schutz bleibt erhalten).
  - Wegtippen publiziert ein MQTT-Ack (`.../ack`) zurück an Loxone.
  - `custom-components/touch_driver.h` bekam dabei erstmals eine I2C-
    Fehlerbehandlung (Rückgabewerte wurden bisher überall ignoriert) —
    macht einen hängenden Touch-Sensor jetzt sichtbar, statt ihn nur still
    im Log verschwinden zu lassen.
  - LoxBerry-Plugin: neues Feld "Meldungs-Kommando" im Panel-Formular
    (Sektion "Sonstiges", gleiches Muster wie "Sleep-Kommando").
  - **Nebenbei behobene, bisher ungetestete Lücke in `bin/bridge.js`:**
    `buildStateFilter()` berücksichtigte Kommando-Topics mit virtuellem
    Eingang (`sleep_cmd_uuid`, jetzt auch `notify_cmd_uuid`) bisher gar
    nicht — Loxone-Änderungen an diesen virtuellen Eingängen wurden nie
    tatsächlich nach MQTT weitergeleitet.
  - Aktive Meldung außerdem sichtbar in der Geräte-Weboberfläche (Kopfzeile-
    Badge + Karte im Status-Tab, dadurch auch im LoxBerry-Plugin-iframe).
  - Health-Check um den PIR-Bewegungssensor ergänzt: da er analog (ADC) statt
    I2C angebunden ist, gibt es dort kein "Kommunikationsfehler"-Signal wie
    bei den I2C-Sensoren — ein Ausfall zeigt sich stattdessen als dauerhaft
    unplausibler Wert (nahe 0V oder nahe VCC statt Schwingen um die
    Ruhespannung ~1,1V). Neue Plausibilitätsprüfung direkt im ADC-Handler
    (~10s sustained, kein einzelner Ausreißer).

### Geändert (MiraiPanel-LCD, Firmware)
- **MQTT-Feldname für den Loxone-Präfix vereinheitlicht: `t_lox_prefix` → `lox_prefix`.**
  Bisher lief `Topic_LoxPrefix` unter zwei verschiedenen JSON-Feldnamen —
  `lox_prefix` über die HTTP-Konfiguration (`/api/config`, Geräte-Weboberfläche)
  und `t_lox_prefix` über MQTT `topics/set` (LoxBerry-Plugin). Jetzt überall
  `lox_prefix`, dadurch braucht das Feld keine Sonderbehandlung mehr in der
  gemeinsamen Topic-Feldliste (`topic_fields()`, `custom-components/web_server.h`).
  Betrifft `api.php` (`build_topics()`) und `dev/mock_server.py` im Plugin.
- **Geräte-Webserver: nur noch eine aktive Verbindung gleichzeitig.**
  Mehrere gleichzeitig geöffnete Browser-Tabs überlasteten den Custom-
  Webserver (ESP-IDF-Default `max_open_sockets=7` nie erhöht, dazu
  `lru_purge_enable` killte still die am längsten inaktive Verbindung) und
  führten zu Hängern/Neustarts. Neuer Endpunkt `/api/session` meldet, ob
  bereits ein Client per WebSocket verbunden ist; die Geräte-Weboberfläche
  zeigt in dem Fall einen Hinweis ("Ein anderes Gerät ist gerade verbunden")
  und startet automatisch, sobald frei. `max_open_sockets` zusätzlich auf 10
  angehoben (defense in depth).
- **Eigener MPR121-Touch-Treiber** (`custom-components/touch_driver.h`)
  ersetzt den Stock-ESPHome-`mpr121`-Treiber der 8 Hardware-Tasten:
  - Echter GPIO-Interrupt (`gpio_isr_handler_add` auf GPIO4) statt
    Dauerpolling jeden Hauptschleifen-Tick.
  - Debounce-Register-Bug behoben — der Stock-Treiber berechnet den
    Debounce-Wert zwar korrekt, schreibt beim eigentlichen Registerzugriff
    aber hart codiert `0` statt des berechneten Werts.
  - Rohe Diagnoseregister (gefilterter Signalwert, Baseline) nutzbar
    gemacht — neue "Touch-Tasten"-Karte im Status-Tab zeigt Signalstärke
    je Taste relativ zum Schwellwert live an.
  - Empfindlichkeit (Schwellwert, Lade­strom, Ladezeit) jetzt über die
    Konfigurationsseite live nachjustierbar, ohne Neustart.

### Geändert
- **Layout-Editor (Seiten-/Positionierung der Widgets) aus dem Plugin entfernt
  — passiert jetzt direkt am Gerät.** Das Panel bekam eine eigene
  Weboberfläche für sein Display-Layout (MiraiPanel-LCD: neuer Tab "Layout",
  eigene `/api/layout`-Endpunkte, sofort wirksam ohne Neustart). Grund:
  dieselbe Drag&Drop-Logik nicht mehr doppelt pflegen (Plugin + Firmware),
  und das Layout so auch ohne LoxBerry/MQTT nutzbar machen. Die Loxone-Raum-/
  Control-Zuordnung (die das Panel gar nicht kennen kann) bleibt unverändert
  auf der Panels-Seite im Plugin. `send_layout` (MQTT) wurde aus `api.php`
  entfernt, da nichts mehr darauf zugreift.
- **Plugin-Seite "Panel" bettet jetzt die komplette Geräte-Weboberfläche ein**
  (Konfiguration/Layout/Status/Netzwerk/Firmware/Log), mit einer eigenen,
  im Plugin-Stil gehaltenen Sub-Tab-Leiste statt der Geräte-eigenen Tab-Leiste
  im iframe (sonst zwei Navigationsebenen übereinander). Dafür in
  MiraiPanel-LCD/web_ui/index.html: URL-Parameter `?tab=...` (direkter
  Tab-Aufruf) und `?embed=1` (blendet Kopfzeile/eigene Tab-Leiste aus,
  zeigt stattdessen einen Hinweis auf den vom Plugin verwalteten
  MQTT-Topic-Feldern). Daneben immer ein Link "Direkt am Gerät öffnen" als
  Fallback (z. B. bei LoxBerry-Fernzugriff über HTTPS — der Browser
  blockiert dann das Einbetten der unverschlüsselten Geräte-Seite als Mixed
  Content). Die "provisorisch"-Markierung der MQTT-Topic-Felder wurde
  entfernt — manuelles Anpassen ist ein bewusst unterstützter Weg für den
  eigenständigen Betrieb ohne LoxBerry, kein unfertiger Zustand.
- **Plugin umbenannt: "MiraiPanel" → "MiraiBridge".** Das Panel/die Firmware
  heißt weiterhin MiraiPanel (eigenes Repo, MiraiPanel-LCD) — nur das
  LoxBerry-Plugin (Bridge + Konfigurations-UI) trägt jetzt den eigenständigen
  Namen. Betrifft `plugin.cfg` (`NAME`/`FOLDER`: `miraipanel` → `miraibridge`,
  `TITLE`: `MiraiPanel` → `MiraiBridge`), den systemd-Service
  (`miraipanel-bridge` → `miraibridge`), `bin/package.json`, sowie alle
  Stellen im UI, die sich auf das Plugin selbst beziehen (Sidebar-Logo,
  Seitentitel, Export/Import-Dateinamen). MQTT-Topics (`mirai/...`) und die
  Bezeichnung der Panel-Geräte selbst sind davon **nicht** betroffen.
- **Netzwerk-Scan ("Panels → Netzwerk scannen") ist jetzt MiraiPanel-exklusiv.**
  Vorher wurde über ESPHomes generisches `<name>/status`-Birth-Topic gesucht,
  wodurch auch beliebige andere ESPHome-Geräte im Netz gefunden wurden. Die
  Firmware veröffentlicht jetzt retained ihre aktuelle IP unter dem eigenen
  `mirai/<name>/ip`-Topic (`EthernetManager::get_ip_str()`); `<name>/status`
  wird nur noch ergänzend für den Online-Status ausgelesen. Behebt auch das
  Problem, dass der Scan eine veraltete WLAN-IP statt der aktuellen LAN-IP
  anzeigte.
- **Panel-Übersicht zeigt jetzt den Online-Status** der bereits konfigurierten
  Panels (nicht nur beim manuellen Scan), automatisch aktualisiert beim Laden
  der Seite sowie nach Speichern/Löschen eines Panels.
- **Theme folgt jetzt der LoxBerry-Systemeinstellung** (hell/dunkel) statt
  fest verdrahtetem Dark-Design. Hell nutzt LoxBerrys Design-Tokens
  (`design-tokens.css`), Dunkel greift automatisch über `body.theme-dark`.
- **Layout-Editor: Licht/Jalousie lassen sich jetzt links/rechts tauschen.**
  Vorher war die X-Position bei halbbreiten Widgets fest verdrahtet und nur
  die Zeile (Y) war per Drag verschiebbar. Jetzt per Drag im Canvas oder über
  eine neue "Spalte"-Auswahl in der Widget-Liste möglich.
- **Einheitliches Erscheinungsbild aller Dropdowns und Text-Eingabefelder.**
  Mehrere Formularfelder (Layout-Editor "Seite"/"Zeile"/"Spalte", Funktions-
  block-Auswahl je Raum-Control, Hardware-Tasten/Sensor-Ziele/Audio-Kommandos)
  hatten keine oder abweichende CSS-Regeln und fielen dadurch auf den nativen,
  hellen Browser-Stil zurück bzw. wirkten kleiner/anders als der Rest der
  Oberfläche. Jetzt gibt es je eine gemeinsame Basis-Regel für alle `<select>`
  und alle Text-/Zahlen-Inputs; einzelne Kontexte passen nur noch die Breite
  an, nicht mehr Farbe/Rahmen/Radius.
- Strukturiertes Logging in `api.php` über LoxBerrys `LBLog`
  (`loxberry_log.php`): Verbindungsfehler (Loxone nicht erreichbar,
  MQTT-Publish fehlgeschlagen) und Admin-Aktionen (Bridge-Neustart) landen
  jetzt in `api.log` im Plugin-Log-Verzeichnis, sichtbar über LoxBerrys
  Log-Manager (System → Log-Dateien).
- **Layout-Editor: Zeilenraster für volle/halbe Widgets und Schalter
  vereinheitlicht** (`GRID_Y`). Vorher durften nur "switch"-Widgets auf die
  9 Unterpositionen einrasten — volle/halbe Widgets nur auf die 3
  Hauptzeilen. Dadurch blieb z. B. nach 1-2 Schaltern am Seitenanfang der
  Rest der vollen Zeile ungenutzt reserviert, bevor das nächste Widget
  starten durfte. Jetzt dürfen alle Widget-Arten auf jede der 9 Positionen
  einrasten.
- **Layout-Editor: Sidebar/Widget-Liste überarbeitet** — Breite auf 560px
  begrenzt (vorher zog sie sich auf breiten Bildschirmen beliebig in die
  Länge, "Zeile"-Dropdown wirkte dadurch absurd breit), Grid-Spalten der
  Zeilen normalisiert, Liste wird jetzt nach Seite gruppiert (Überschriften
  "Seite 1/2/3") statt alle Seiten ununterscheidbar untereinander zu zeigen.
- **Layout-Editor: Canvas-Vorschau optisch überarbeitet** — Gehäuse-Rahmen
  mit Verlauf/Schatten statt flacher schwarzer Fläche, Widget-Kacheln als
  gut lesbare neutrale Karten statt dauerhaftem Grün-Wash (Akzentfarbe
  erscheint jetzt gezielt nur noch bei Hover/Drag als Feedback).

- **Eingebettete Geräte-Seite übernimmt jetzt das aktive LoxBerry-Theme**
  (hell/dunkel) statt immer auf ihr eigenes Dunkel-Default zu fallen. Die
  Panel-Seite erkennt `body.theme-dark` (von LoxBerry serverseitig gesetzt)
  und hängt `&theme=light`/`&theme=dark` an die iframe-URL an; die
  Geräte-Seite (MiraiPanel-LCD: `web_ui/index.html`) übernimmt diesen
  Parameter beim ersten Laden als Theme-Vorgabe. Der eigene Umschalter der
  Geräte-Seite bleibt beim direkten (nicht eingebetteten) Aufruf unverändert
  nutzbar — im Embed-Modus ist die Kopfzeile mit dem Umschalter ohnehin
  bereits ausgeblendet.

### Behoben
- Plugin-Icons fehlten (`icons/` war leer) und führten bei der Installation
  zu `cp: cannot stat '.../icons/*'` sowie Fallback auf Default-Icons. Jetzt
  liegen `icon_64.png`, `icon_128.png`, `icon_256.png` und `icon_512.png` bei.
- In `api.php`'s `bridge_status`-Aktion überschattete eine lokale Variable
  `$log` (Logfile-Tail-Text) das globale `LBLog`-Objekt gleichen Namens —
  umbenannt zu `$logtail`.
- **Theme "Glass" (und vermutlich weitere Nicht-Dark-Themes) blieb trotz
  Theme-Umschaltung hell/weiß.** Ursache: `--surf2` (Hintergrund von
  Inputs/Selects/Badges/Funktionsblock-Zeilen) war auf `--lb-gray-100`
  gemappt — ein Token, das außer unserem eigenen `theme-dark`-Override kein
  LoxBerry-Theme selbst überschreibt. Jetzt auf `--lb-input-bg` umgestellt,
  das von Themes wie Glass tatsächlich pro Theme gepflegt wird.
- **`config/bridge.json` enthielt Test-Panels und Test-Werte** bei den
  globalen Feldern, die aus lokalen Mock-Server-Läufen stammten (der Mock-
  Server schrieb bisher direkt in dieselbe Datei, die auch ins Plugin-Paket
  wandert). Config zurückgesetzt; `dev/mock_server.py` persistiert jetzt in
  einer eigenen `dev/mock_bridge.json`, sodass das nicht mehr passieren kann.
- **Status-Seite: Licht-Helligkeit (Master-Helligkeit) blieb immer bei 0,
  obwohl das Panel-Display korrekt ~30 % zeigte.** Ursache: `bin/bridge.js`s
  `buildStateFilter()` sammelte nur die States der Steuerung selbst
  (`loxCtrl.states`), nicht die ihrer Subcontrols. Master-Helligkeit ist
  aber ein Subcontrol (`<uuid>/masterValue`, siehe `api.php`
  `build_topics()`) — dessen State-UUID landete nie im Filter, Loxone
  sendete den Wert korrekt, die Bridge hat ihn aber lautlos verworfen
  (`publishState()`'s `stateFilter`-Check). Fix sammelt jetzt generisch
  auch alle `subControls`-States mit — deckt automatisch auch künftige
  Subcontrol-basierte Topics ab, nicht nur `masterValue`. Debuggt über ein
  Live-Diagnose-Muster (`applyStatus` per Konsole umbiegen, Rohwerte pro
  WS-Push loggen) statt Vermutungen — die parallel gemeldete Jalousie-
  Anzeige stellte sich dabei als vorübergehender `bridge.json`-Sync-Zustand
  heraus, kein Code-Fehler.

### Hinweise
- **Jalousie-Pool: unproblematisch in beide Update-Reihenfolgen.** Neue
  Firmware + altes Plugin funktioniert weiter (Alias `t_blinds_pos` auf
  Instanz 1). Neues Plugin + alte Firmware ignoriert die neuen indizierten
  Felder, Panel behält den letzten Stand (kein Datenverlust). Für mehr als
  eine Jalousie pro Panel ist trotzdem die neue Firmware nötig (Compile/
  Flash nur vom Heim-PC aus möglich, siehe unten) — reine Konfiguration
  einer einzelnen Jalousie ist von diesem Update nicht betroffen.
- **`t_lox_prefix` → `lox_prefix`: Plugin und Firmware müssen zusammen
  aktualisiert sein.** Bis die neu geflashte Firmware auf dem Panel läuft,
  kommt eine über das Plugin gesendete Präfix-Änderung nicht an (altes
  Firmware-Feld erwartet noch `t_lox_prefix`) — betrifft nur das
  Ändern/Neusetzen des Loxone-Präfix in genau diesem Übergangsfenster,
  nicht den laufenden Betrieb mit bereits gesetztem Präfix.
- Änderungen an der Firmware (`mirai/<name>/ip`-Publish) erfordern ein
  Neu-Kompilieren/Flashen von MiraiPanel-LCD und lassen sich von dieser
  Entwicklungsumgebung aus nicht end-to-end testen (nur gegen den lokalen
  Mock-Server unter `dev/mock_server.py`).
- Das mitgelieferte `LoxBerry-Plugin-MiraiPanel.zip` im Projekt-Root ist mit
  altem Stand (u. a. der kontaminierten `config/bridge.json` sowie dem alten
  Plugin-Namen `miraipanel`) gepackt — muss vor dem nächsten Install-Test
  komplett neu gepackt werden (sinnvollerweise auch gleich umbenannt, z. B.
  `LoxBerry-Plugin-MiraiBridge.zip`).
- **Die Ordner-/Paketnamen-Änderung (`miraipanel` → `miraibridge`) bedeutet
  für LoxBerry eine komplette Neuinstallation, kein Update.** Eine bereits
  installierte "miraipanel"-Instanz (z. B. auf deinem LoxBerry CM5) bleibt
  als eigenständige Installation bestehen und muss über die LoxBerry
  Plugin-Verwaltung manuell deinstalliert werden — vorher die aktuelle
  Konfiguration über die neue Export-Funktion (Einstellungen → Konfiguration
  exportieren) sichern und nach der Neuinstallation unter MiraiBridge wieder
  importieren.
