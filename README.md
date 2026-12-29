# MiraiBridge

LoxBerry-Plugin, das die [MiraiPanel-LCD](https://github.com/Holzmusik/MiraiPanel-LCD)-Firmware
(ESP32-P4-Touchpanel für Loxone) mit einem Loxone-Miniserver verbindet.

Übersetzt zwischen Loxone (Miniserver-WebSocket, `jdev/sps/io/...`) und MQTT
in dem Topic-Schema, das die Firmware erwartet — Heizung, Jalousien, Licht,
Schalter, Sensoren, Szenen und (neu) Audio-Zonen (echter Loxone Audioserver
oder Sonn Core, siehe unten).

## Komponenten

- `bin/bridge.js` — Node-Dienst: Miniserver-WebSocket ↔ MQTT-Broker,
  läuft dauerhaft als systemd-Dienst.
- `bin/audioserver.js` — direkte WebSocket-Verbindung zu einem Loxone
  Audioserver (oder Sonn Core, das denselben nachbildet) für Titel/Artist/
  Cover/Lautstärke-Updates in Echtzeit, unabhängig von der Loxone-Struktur.
- `webfrontend/htmlauth/` — Konfigurationsoberfläche (Panel-Zuordnung,
  Raum-/Control-Auswahl aus `LoxAPP3.json`, Sensor-Ziele, Audio-Setup).
- `webfrontend/html/cover_proxy.php` — Cover-Art-Proxy (Resize via GD),
  ohne Login erreichbar (Zugriff vom Panel selbst).

## Installation

1. Plugin als ZIP über "Plugin installieren" hochladen.
2. `postinstall.sh` installiert die Node.js-Abhängigkeiten (`bin/package.json`).
3. Im Konfigurationsmenü: Miniserver auswählen, Panel(s) anlegen, Räume/
   Controls zuordnen.
4. "An Panel senden" — schreibt die passenden MQTT-Topics auf das Panel und
   löst einen Neustart aus.

## Audio: Sonn Core oder echter Loxone Audioserver

Für Audio-Zonen reicht die Angabe von Host + Zonen-Nummer (`audioserver_host`/
`audioserver_zone` in `config/bridge.json`) — die Bridge liest den
Wiedergabestatus per WebSocket (`:7091`) und sendet Transport-Kommandos per
HTTP (`:7090`), unabhängig davon, ob dahinter ein echter Audioserver oder
Sonn Core (das gegenüber dem Miniserver einen vollwertigen AudioZoneV2
emuliert) steckt — beide sprechen dasselbe Protokoll auf denselben Ports.

**Stand 2026-09:** verifiziert gegen Sonn Cores Emulation; gegen echte
Loxone-Audioserver-Hardware noch nicht getestet (keine Testhardware
verfügbar) — sollte nach aktuellem Kenntnisstand identisch funktionieren,
ist aber noch nicht bestätigt.

## Zeitsynchronisation fürs Panel

Optional kann die Bridge dem Panel die aktuelle Uhrzeit per MQTT liefern —
unabhängig davon, ob/wie SNTP auf dem Panel erreichbar ist, und ohne dafür
ein eigenes Loxone-Programmobjekt bauen zu müssen. Config pro Panel
(`time_sync` in `config/bridge.json`):

```json
"time_sync": { "enabled": true, "source": "system", "topic": "miraipanel/time" }
```

`source: "system"` nutzt die Systemuhr des LoxBerry selbst (`new Date()`,
alle 30s als ISO-8601-UTC, z.B. `"2026-12-02T13:35:07.123Z"` publiziert).
`source: "loxone"` ist als Wert vorgesehen, aber noch nicht implementiert —
die Bridge loggt dann nur eine Warnung und publiziert nichts.

**Wichtig:** `topic` ist ein frei wählbarer String, den Bridge und Panel
nicht automatisch abgleichen — derselbe Wert muss zusätzlich 1:1 in der
Panel-eigenen Weboberfläche unter „Zeitsynchronisation" → „Zeit-Sync-Topic
(MQTT)" eingetragen werden, sonst hört das Panel nie zu.

## Bridge-Überwachung in Loxone (Status/Heartbeat)

Die Bridge publiziert zwei Dienst-Topics, mit denen Loxone erkennen kann, ob
der Dienst noch läuft — dafür im MQTT Gateway (Tab „Abonnements") einmalig
abonnieren und per Virtuellem Eingang/UDP-Befehl nach demselben Muster wie
die übrigen `mirai/...`-Topics auswerten:

- `mirai/bridge/status` — `online`/`offline`, **retained**, als MQTT-Last-Will
  gesetzt. Stirbt der Bridge-Prozess oder reißt die Verbindung zum Broker ab,
  setzt der Broker selbst (ohne Zutun der Bridge) automatisch `offline`.
- `mirai/bridge/heartbeat` — aktuelle Unix-Zeit, alle 60s publiziert,
  **nicht retained** (ein alter Wert soll nach einem Absturz nicht wie ein
  frisches Lebenszeichen aussehen). Kommt bewusst nur, wenn die Bridge
  **zusätzlich** zur Broker-Verbindung auch beim Miniserver authentifiziert
  ist — ohne Miniserver-Verbindung ist die Bridge für Panels/Loxone ohnehin
  nutzlos, auch wenn MQTT selbst noch steht. In Loxone per Watchdog
  überwachen: bleibt der Wert länger als ~2 Minuten stehen, hängt entweder
  die Bridge selbst oder ihre Verbindung zum Miniserver.

## Wallbox / EV-Laden (Easee + Polestar)

Verbindet die Wallbox-Ladeleistung/-zustand (EaseeMQTT-Plugin) mit den
Fahrzeugdaten (PolestarMQTT-Plugin) zu einem festen Topic-Schema fürs
Panel-Widget. In den Bridge-Einstellungen eingerichtet (Easee-/Polestar-
Topic-Prefix, Polestar-Fahrzeug-IDs, pro Slot Bezeichnung + Easee-
Charger-ID + optionales Fallback-Foto) — kein Loxone-Bezug, unabhängig von
`panels`/`controls`.

- `mirai/wallbox/<n>/state/*` (`n` = 1-3, retained): `has_wallbox`,
  `has_vehicle`, `vehicle_name`, `soc_pct`, `range_km`, `status_text`,
  `power_kw`, `plug_connected`, `charging`.
- `mirai/wallbox/<n>/cmd/*`: `start`/`stop` (immer, geht an Easee) sowie
  `target_soc`/`amp_limit`/`charge_now`/`charge_stop` (nur wenn dem Slot
  gerade ein Fahrzeug zugeordnet ist, geht an Polestar — das Fahrzeug
  stoppt den Ladevorgang beim Erreichen von `target_soc` selbstständig,
  die Bridge überwacht dafür nichts selbst).

**Automatische Fahrzeug-Zuordnung:** Easee weiß nicht, welches Fahrzeug an
einer Wallbox hängt (Easees API hat kein VIN-/Fahrzeugfeld). Die Bridge
beobachtet stattdessen Zustandswechsel: verbindet sich eine Wallbox UND
wechselt innerhalb von 120 Sekunden *genau ein* konfiguriertes
Polestar-Fahrzeug von getrennt auf verbunden, gilt das als Treffer. Mehrere
gleichzeitige Kandidaten (zwei Wallboxen oder zwei Fahrzeuge im selben
Fenster) ergeben bewusst KEINE Zuordnung (Log-Warnung statt Raten) — der
Slot zeigt dann "kein Fahrzeug" mit dem hinterlegten Fallback-Foto und nur
einfachem Easee-Start/Stop, ohne Ziel-Ladestand-Funktion. Die Zuordnung
gilt nur bis zum nächsten Trennen der Wallbox bzw. des Fahrzeugs.

## Lizenz / Drittanbieter-Bibliotheken

Dieses Projekt steht unter der [MIT-Lizenz](LICENSE). Verwendete
Open-Source-Abhängigkeiten der Node.js-Bridge samt jeweiliger Lizenz siehe
[THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).
