'use strict';

const fs   = require('fs');
const path = require('path');
const net  = require('net');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const WebSocket = require('ws');
const mqtt = require('mqtt');
const { getAudioserverClient } = require('./audioserver');
const { getAudioserverControlClient } = require('./audioserver_auth');
const { setupLoxoneRadioStreams } = require('./loxone_radio_setup');
const loxberrylog = require('./loxberrylog');

// ── Pfade: LoxBerry vs. lokale Entwicklung ─────────────────
// Auf dem LoxBerry liegen bin/, config/, data/ und log/ in
// getrennten Systemverzeichnissen; im Entwicklungs-Checkout
// sind sie Geschwister-Ordner neben bin/.
const LBHOMEDIR = process.env.LBHOMEDIR || '';
const PLUGIN_FOLDER = path.basename(__dirname); // 'miraibridge' auf LoxBerry, 'bin' lokal

// Macht LoxBerrys "Log-Level"-Schalter (Plugin-Verwaltung) fuer die
// hochfrequenten Zeilen ([cmd]/[latenz]/[state], je Befehl/Zustands-
// aenderung EINE Zeile) nutzbar - real bestaetigt als Hauptursache fuer
// unkontrolliertes Wachstum von bridge.log (2026-09-18). Siehe
// bin/loxberrylog.js (identisch zum Schwester-Plugin KNXtoLOX).
const logLevel = loxberrylog.create(PLUGIN_FOLDER, LBHOMEDIR);

// Zeitstempel vor jeder Log-Zeile — ohne war bisher nicht nachvollziehbar, wie
// lange z.B. ein Miniserver-Ausfall oder eine Reconnect-Schleife gedauert hat.
// Lokalzeit statt toISOString() (2026-09-22): Date.prototype.toISOString()
// gibt IMMER UTC zurück, unabhängig von der System-Zeitzone des LoxBerry -
// im Log stand dadurch z.B. 09:11 Uhr, obwohl es lokal (Europe/Berlin,
// Sommerzeit UTC+2) tatsächlich 11:11 Uhr war. Die Date-Getter (getHours()
// etc.) verwenden dagegen die System-Zeitzone, genau wie sie z.B. `date`
// auf der Kommandozeile des LoxBerry anzeigen würde.
function localTimestamp() {
  const d = new Date();
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` +
         `T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}
for (const lvl of ['log', 'warn', 'error']) {
  const orig = console[lvl].bind(console);
  console[lvl] = (...args) => orig(localTimestamp(), ...args);
}

const PATHS = LBHOMEDIR
  ? {
      cfg:  path.join(LBHOMEDIR, 'config', 'plugins', PLUGIN_FOLDER, 'bridge.json'),
      data: path.join(LBHOMEDIR, 'data',   'plugins', PLUGIN_FOLDER),
    }
  : {
      cfg:  path.join(__dirname, '..', 'config', 'bridge.json'),
      data: path.join(__dirname, '..', 'data'),
    };

const CFG_FILE = PATHS.cfg;

function loadConfig() {
  try {
    return JSON.parse(fs.readFileSync(CFG_FILE, 'utf8'));
  } catch (e) {
    console.error('[config] Fehler beim Laden (', CFG_FILE, '):', e.message);
    process.exit(1);
  }
}

const cfg = loadConfig();
const { setupCustomTopics } = require('./custom_topics');

// ── Miniserver- und MQTT-Zugangsdaten aus der LoxBerry-Systemkonfiguration ──
// Das Plugin speichert nur die Miniserver-Nummer (msno); Host/User/Pass für
// Miniserver und MQTT-Broker stammen aus general.json (Miniserver-Widget bzw.
// MQTT-Gateway-Plugin), damit sie nicht doppelt gepflegt werden müssen.
function readGeneralJson() {
  const LBHOMEDIR = process.env.LBHOMEDIR || '/opt/loxberry';
  const generalPath = path.join(LBHOMEDIR, 'config', 'system', 'general.json');
  return JSON.parse(fs.readFileSync(generalPath, 'utf8'));
}

function loadMiniserverConn(msno) {
  if (!msno) throw new Error('Keine Miniserver-Nummer (loxone.msno) in bridge.json konfiguriert');
  const general = readGeneralJson();

  // LoxBerry 4.x general.json: Miniserver-Objekt, Keys 1-indexiert als Strings.
  // Feldnamen: Ipaddress, Port, Admin_raw, Pass_raw (verifiziert mit LoxBerry 4.x)
  const msSection = general.Miniserver || general.Miniservers;
  const ms = msSection && (msSection[msno] || msSection[String(msno)]);
  if (!ms) throw new Error(`Miniserver #${msno} nicht in LoxBerry general.json gefunden`);

  const host = ms.Ipaddress || ms.IPAddress;
  if (!host) throw new Error(`Miniserver #${msno}: IP-Adresse nicht gefunden`);

  return {
    host,
    port: ms.Port   || 80,
    user: ms.Admin_raw || ms.Admin || '',
    pass: ms.Pass_raw  || ms.Pass  || '',
  };
}

// Sicherheitsreview 2026-12-03 (M5): die Bridge verband sich bisher IMMER
// per Klartext-MQTT, egal ob der Broker TLS anbietet. TLS ist hier bewusst
// opt-in über die eigene bridge.json (cfg.mqtt.tls/caFile/port), NICHT über
// general.json - LoxBerrys eigenes MQTT-Gateway-Plugin kennt kein TLS-Flag,
// und general.json wird von diesem Plugin nicht verwaltet. Ob der Broker
// TLS spricht, entscheidet weiterhin der Nutzer selbst (Klartext bleibt
// möglich, solange der Broker den Port noch anbietet) - ohne cfg.mqtt.tls
// verhält sich das hier exakt wie vorher, nichts bricht bei bestehenden
// Installationen.
function loadMqttConn() {
  const general = readGeneralJson();
  const m = general.Mqtt;
  if (!m || !m.Brokerhost) throw new Error('MQTT Gateway ist in LoxBerry nicht konfiguriert (general.json → Mqtt.Brokerhost)');
  const mqttCfg = cfg.mqtt || {};
  const tls = !!mqttCfg.tls;
  if (!tls) {
    console.warn('[mqtt] Verbindung läuft unverschlüsselt (Klartext) - TLS wird empfohlen, siehe README ("cfg.mqtt.tls" in bridge.json)');
  } else if (!mqttCfg.caFile) {
    throw new Error('cfg.mqtt.tls ist aktiviert, aber cfg.mqtt.caFile fehlt (Pfad zum CA-Zertifikat des Brokers)');
  }
  // general.json kennt i.d.R. nur den ueberhaupt konfigurierten Broker-Port
  // (meist 1883) - ein separat per Hand eingerichteter TLS-Listener (8883)
  // taucht dort nicht automatisch auf. Explizites cfg.mqtt.port gewinnt
  // immer; sonst beim Umstieg auf TLS den uebliche Standardport annehmen,
  // statt blind general.json's Plaintext-Port fuer TLS zu benutzen.
  let port = parseInt(m.Brokerport, 10) || 1883;
  if (mqttCfg.port) port = parseInt(mqttCfg.port, 10);
  else if (tls && port === 1883) port = 8883;
  return {
    host: m.Brokerhost,
    port,
    user: m.Brokeruser || undefined,
    pass: m.Brokerpass || undefined,
    tls,
    caFile: mqttCfg.caFile,
  };
}

// loadMiniserverConn/loadMqttConn werden erst in main() aufgerufen,
// damit Fehler sauber geloggt werden (vorher gab es process.exit(1)
// noch bevor irgendeine Ausgabe in die Log-Datei geschrieben wurde).

// cfg Struktur (bridge.json — MQTT-Broker- und Miniserver-Zugangsdaten stehen
// NICHT hier, sondern in LoxBerrys general.json, siehe loadMiniserverConn/loadMqttConn):
// {
//   "loxone": { "msno": 1 },
//   "panels": [
//     {
//       "name": "miraipanel",          // ESPHome device name (MQTT target)
//       "room_uuid": "...",            // Loxone Raum-UUID
//       "controls": {                  // UUID → Typ-Mapping (aus LoxAPP3.json)
//         "<uuid>": { "type": "IRoomControllerV2", "widget": "content_heating" },
//         "<uuid>": { "type": "Jalousie",            "widget": "content_blinds1" }, // Pool, bis zu 4 Instanzen (content_blinds1-4)
//         "<uuid>": { "type": "AudioZoneV2",        "widget": "content_Audio_small" },
//         "<uuid>": { "type": "LightControllerV2",  "widget": "content_light"  }
//       },
//       "topic_prefix": "loxone/",    // Prefix der Loxone-MQTT-Topics
//       "time_sync": {                // optional (2026-12-02) — siehe setupTimeSync()
//         "enabled": true,
//         "source": "system",         // "system" = LoxBerry-Systemuhr (new Date()).
//                                     // "loxone" ist als Wert erlaubt, aber NICHT
//                                     // implementiert — wird nur geloggt und übersprungen.
//         "topic": "miraipanel/time"  // absolutes Topic, Payload = ISO-8601-UTC
//                                     // (new Date().toISOString(), z.B.
//                                     // "2026-12-02T13:35:07.123Z").
//                                     // WICHTIG: dieser exakte String muss 1:1 in der
//                                     // Panel-eigenen Weboberfläche unter "Zeitsynchro-
//                                     // nisation" → "Zeit-Sync-Topic (MQTT)" eingetragen
//                                     // werden (Topic_TimeSync/t_time_sync in der
//                                     // MiraiPanel-LCD-Firmware) — Bridge und Panel finden
//                                     // sich sonst nicht automatisch, das Topic wird hier
//                                     // nur publiziert, nie an die Firmware gemeldet.
//       }
//     }
//   ],
//   "wallbox": {                  // optional (2026-12-17) — siehe setupWallbox()
//     "easee_prefix": "easee/",    // Topic-Prefix des EaseeMQTT-Plugins
//     "polestar_prefix": "polestar/", // Topic-Prefix des PolestarMQTT-Plugins
//     "vehicles": ["car1", "car2"], // ALLE zu beobachtenden Polestar-IDs
//                                    // (fuer die Zeit-Korrelation — nicht nur
//                                    // die aktuell zugeordneten)
//     "slots": [                    // IMMER genau 3 Eintraege, null = unbenutzt
//       { "label": "Carport links",  "easee_charger_id": "EH1" },
//       { "label": "Carport rechts", "easee_charger_id": "EH2" },
//       null
//     ]
//   }
// }

// ── Loxone Struktur laden ──────────────────────────────────
function fetchLoxStructure(lox, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    const auth = Buffer.from(`${lox.user}:${lox.pass}`).toString('base64');
    const options = {
      host: lox.host,
      port: lox.port || 80,
      path: '/data/LoxAPP3.json',
      headers: { 'Authorization': 'Basic ' + auth }
    };
    const req = http.get(options, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error(`HTTP ${res.statusCode}`));
        return;
      }
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try { resolve(JSON.parse(data)); }
        catch (e) { reject(e); }
      });
    });
    // Ohne Timeout hängt ein halboffener Socket das gesamte main() (und damit
    // MQTT + Audio) für immer.
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`Timeout nach ${timeoutMs}ms`)));
    req.on('error', reject);
  });
}

// ── State-UUID-Filter aus LoxAPP3.json aufbauen ────────────
// Liest alle in bridge.json konfigurierten Control-UUIDs, sucht deren
// State-Variablen in LoxAPP3.json und gibt ein Set der relevanten
// State-UUIDs zurück. Nur diese werden von Loxone nach MQTT weitergeleitet.
function buildStateFilter(cfg, loxStructure) {
  const stateUuids = new Set(); // state-uuid → MQTT-Topic
  if (!loxStructure || !loxStructure.controls) return stateUuids;

  const loxControls = loxStructure.controls;

  for (const panel of cfg.panels || []) {
    for (const controlUuid of Object.keys(panel.controls || {})) {
      const loxCtrl = loxControls[controlUuid] || loxControls[controlUuid.toLowerCase()];
      if (!loxCtrl || !loxCtrl.states) {
        console.warn(`[bridge] Control ${controlUuid} nicht in LoxAPP3.json — übersprungen`);
        continue;
      }
      for (const stateUuid of Object.values(loxCtrl.states)) {
        stateUuids.add(stateUuid.toLowerCase());
      }
      // Subcontrols (z.B. LightControllerV2 → ".../masterValue") haben eigene
      // states-Objekte, die hier separat mit aufgenommen werden müssen — sonst
      // filtert buildStateFilter() ihre State-UUIDs heraus, obwohl api.php
      // build_topics() genau solche Subcontrol-States als t_*-Topic verwendet
      // (z.B. t_light_master). Loxone sendet den Wert dann zwar, die Bridge
      // verwirft ihn aber lautlos (siehe publishState()'s stateFilter-Check).
      for (const sub of Object.values(loxCtrl.subControls || {})) {
        for (const stateUuid of Object.values(sub.states || {})) {
          stateUuids.add(stateUuid.toLowerCase());
        }
      }
    }

    // sleep_cmd_uuid ist ein Loxone-Schalter (Switch/TimedSwitch) — der
    // relevante Zustand ist states.active (0/1), nicht states.value.
    // Wenn die UUID direkt eine State-UUID ist (kein Control-Treffer), wird
    // sie unverändert übernommen (rückwärtskompatibel).
    const sleepUuid = panel['sleep_cmd_uuid'];
    if (sleepUuid) {
      const loxCtrl = loxControls[sleepUuid] || loxControls[String(sleepUuid).toLowerCase()];
      const stateUuid = (loxCtrl && loxCtrl.states && (loxCtrl.states.active || loxCtrl.states.value)) || sleepUuid;
      stateUuids.add(String(stateUuid).toLowerCase());
    }

    // notify_cmd_uuid bleibt wie bisher (InfoOnly/value-basiert)
    const notifyUuid = panel['notify_cmd_uuid'];
    if (notifyUuid) {
      const loxCtrl = loxControls[notifyUuid] || loxControls[String(notifyUuid).toLowerCase()];
      const stateUuid = (loxCtrl && loxCtrl.states && loxCtrl.states.value) || notifyUuid;
      stateUuids.add(String(stateUuid).toLowerCase());
    }
  }

  // Globale Werte (Zeit & Außenklima, siehe Einstellungen-Tab) — einfache
  // Info-Controls (InfoOnlyAnalog/TextState), bei denen uuidAction meist mit
  // states.value übereinstimmt. Falls die Struktur ein explizites states.value
  // liefert, das nehmen — sonst die UUID direkt (deckt beide Fälle ab).
  for (const uuid of Object.values(cfg.global || {})) {
    if (!uuid) continue;
    const loxCtrl = loxControls[uuid] || loxControls[String(uuid).toLowerCase()];
    const stateUuid = (loxCtrl && loxCtrl.states && loxCtrl.states.value) || uuid;
    stateUuids.add(String(stateUuid).toLowerCase());
  }

  return stateUuids;
}

// ── Command-UUID-Allowlist aus bridge.json + LoxAPP3.json ──────────────────
// Sicherheitsreview 2026-11-27 (Punkt 3), nachgebessert 2026-11-28: Panel →
// Loxone lief ursprünglich komplett ungefiltert - jede UUID, die irgendein
// MQTT-Client unter mirai/lox/<serial>/<uuid>/cmd published, landete 1:1 als
// jdev/sps/io/<uuid>/<value> bei Loxone (Verbindung läuft mit vollen
// Admin-Rechten, siehe sendToLoxone()).
//
// Die erste Fassung dieser Allowlist enthielt NUR die Control-UUIDs selbst
// (panel.controls-Keys) - das reicht für Heizung/Licht/Schalter ("cmd" =
// die uuidAction der Control selbst, identisch zum Control-Key), aber NICHT
// für Jalousie Hoch/Runter oder Licht-Master/-Farbe: die adressieren eigene
// States-UUIDs (states.up/down/position/color), nicht die Control-UUID -
// siehe MiraiPanel-LCD modules/blinds_template.yaml (Topic_Blinds_Up_${n}
// kommt aus states['up'], ein eigenständiger Virtual-Input). Die erste
// Fassung hätte also echte Jalousie-Befehle verworfen. Deshalb hier
// dieselbe states+subControls-Traversierung wie buildStateFilter() oben,
// zusätzlich inkl. der Control-UUIDs selbst, aber OHNE cfg.global (reine
// Lese-Werte für die Panel-Anzeige, nie ein Schreib-Ziel vom Panel aus).
function buildCommandAllowlist(cfg, loxStructure) {
  const uuids = new Set();
  const add = (u) => { if (u) uuids.add(String(u).toLowerCase()); };
  const loxControls = (loxStructure && loxStructure.controls) || {};

  for (const panel of cfg.panels || []) {
    for (const controlUuid of Object.keys(panel.controls || {})) {
      add(controlUuid);
      const loxCtrl = loxControls[controlUuid] || loxControls[controlUuid.toLowerCase()];
      if (!loxCtrl) continue;
      for (const stateUuid of Object.values(loxCtrl.states || {})) add(stateUuid);
      for (const sub of Object.values(loxCtrl.subControls || {})) {
        for (const stateUuid of Object.values(sub.states || {})) add(stateUuid);
      }
    }
    add(panel.sleep_cmd_uuid);
    // Hardware-Tasten S1–S8 (api.php build_topics: t_sw1..t_sw8)
    for (const u of panel.hw_keys || []) add(u);
    // Sensor-Ziele (t_rt, t_rh, t_co2, t_voc, t_pir, t_mic, t_brightness, t_lux, t_supply_power)
    for (const u of Object.values(panel.sensor_targets || {})) add(u);
  }
  return uuids;
}

// ── Echter Loxone Audioserver ODER Sonn Core — reines Protokoll-Routing ────
// 2026-09-10 auf Hardware verifiziert (gegen Sonn Cores Emulation eines
// AudioZoneV2 — ECHTE Loxone-Audioserver-Hardware stand nicht zum Test zur
// Verfügung, siehe Diskussion/[[project_miraipanel_audioserver_bridge]]):
//   - Lesen:   ws://<host>:7091/ws/rfc6455 pusht "audio_event" für alle
//              Zonen einer Box, KEINE Authentifizierung nötig (audioserver.js)
//   - Schreiben: http://<host>:7090/audio/<zone>/play|pause|next|prev|
//              volume/<0-100> — GET reicht, Antwort {"<cmd>_result":[],...}
//              (dieselbe klassische Route, die die Firmware für Favoriten
//              schon nutzt, siehe MiraiPanel-LCD MiraiPanel.yaml roomfav/play)
//
// Bewusst KEINE Loxone-Struktur/UUID-Anbindung nötig — Sonn Core emuliert
// gegenüber dem Miniserver zwar einen vollwertigen AudioZoneV2, aber diese
// beiden Ports antwortet dieselbe Box unabhängig davon direkt, ob dahinter
// Sonn Core oder ein echter Audioserver steckt. Die Bridge muss deshalb nur
// IP + Zonen-Nummer kennen (dieselben Werte, die auf dem Panel unter
// "AudioServer IP"/"AudioServer Zone" ohnehin schon konfiguriert werden) —
// kein Unterschied im Code zwischen Sonn Core und echtem Audioserver V2.
//
// Config pro Panel (bridge.json):
//   "audio_zone_topic":  "mirai/audio/<irgendwas>"  (bereits vorhandenes Feld
//                         — MQTT-Basis-Topic, das die Firmware kennt)
//   "audioserver_host":  "192.168.179.14"           (neu)
//   "audioserver_zone":  5                           (neu — playerid der Zone)
// Panels ohne audioserver_host/audioserver_zone werden übersprungen (Sonn
// Core publiziert dann wie bisher direkt selbst, ohne dass diese Bridge
// überhaupt beteiligt ist).
// Raumfavoriten ändern sich selten (Nutzer legt sie in der Loxone-App an) —
// alle 10 Minuten neu abfragen reicht, hält aber die retained MQTT-Kopie
// aktuell falls sich doch mal was ändert, ohne die Box unnötig zu pollen.
const FAVORITES_REFRESH_MS = 10 * 60 * 1000;

// Sonn Core liefert manche coverurl-Werte in getroomfavs_result nicht direkt,
// sondern über seinen eigenen Re-Proxy-Wrapper
// "/imgcache/<cache-id>/<base64(original-url)>?viaproxy=<uuid>". Auf
// Hardware beobachtet (2026-12-02, nach einem Sonn-Core-Dev-Update): Sonn
// Cores eigene Web-UI kann diesen Wrapper auflösen (eigene Session), unser
// anonymer Fetch in cover_proxy.php bekommt dagegen HTTP 502 — vermutlich
// eine Session-/Referer-Prüfung, die nur innerhalb von Sonn Cores eigenem
// Frontend gilt. Da die Bridge laut Design egal funktionieren soll, ob
// Sonn Core oder ein echter Audioserver dahintersteckt (siehe Kommentar
// oben), wickeln wir diesen Wrapper hier aus: base64 decodieren ergibt
// meist eine öffentlich erreichbare Original-URL (CDN etc.), die ohne
// Sonn-Core-Session funktioniert. Erkennung/Decodierung schlägt fehl →
// Original-URL unverändert lassen (kein Totalausfall durch einen zu
// aggressiven Unwrap-Versuch).
function unwrapSonnCoreImgcache(url) {
  if (!url) return url;
  // "=" gehört zur Capture-Gruppe dazu (2026-12-03 nachgebessert) - Padding
  // am Ende eines base64-Strings ist in einem URL-Pfadsegment unbedenklich
  // (RFC 3986), wurde hier aber abgeschnitten, sobald die Original-URL-Länge
  // Padding brauchte (nicht durch 3 teilbar) → kaputtes base64 → Decodierung
  // ergab keine gültige http(s)-URL → Fallback auf die Wrapper-URL, die dann
  // wieder am 502 scheiterte. Erklärt, warum nur EINIGE Cover betroffen waren.
  const m = /\/imgcache\/[^/]+\/([A-Za-z0-9_=-]+)/.exec(url);
  if (!m) return url;
  try {
    const b64 = m[1].replace(/-/g, '+').replace(/_/g, '/');
    const decoded = Buffer.from(b64, 'base64').toString('utf8');
    if (/^https?:\/\//i.test(decoded)) {
      if (logLevel.enabled(logLevel.DEBUG)) console.log(`[cover] imgcache entpackt: ${url} -> ${decoded}`);
      return decoded;
    }
    if (logLevel.enabled(logLevel.DEBUG)) console.warn(`[cover] imgcache erkannt, aber Decodierung ergab keine http(s)-URL, Original behalten: ${url} -> "${decoded}"`);
  } catch (e) { /* Decodierung fehlgeschlagen — Original-URL behalten */ }
  return url;
}

// ── Zeitsynchronisation fürs Panel (2026-12-02) ────────────
// Siehe "time_sync" im bridge.json-Schema-Kommentar oben. Gibt der
// MiraiPanel-LCD-Firmware eine Zeitquelle unabhängig von SNTP — für Panels
// ohne direkten Internetzugriff, oder einfach als zweite, von Loxone
// unabhängige Quelle (date/time/weekday/year mussten bisher über eigene
// Loxone-Programmobjekte gebaut werden, nur um die Uhr am Panel anzuzeigen).
// Bewusst NICHT retained (anders als die meisten anderen Publishes dieser
// Bridge): ein lange zurückliegender, retained hängengebliebener Zeitstempel
// nach einem Bridge-Ausfall wäre aktiv irreführend (falsche Uhrzeit wirkt
// schlimmer als gar keine Topic-Nachricht) — die Firmware fällt in dem Fall
// einfach auf SNTP/die letzte per settimeofday() gesetzte Zeit zurück.
const TIME_SYNC_INTERVAL_MS = 30 * 1000;

function setupTimeSync(cfg, mqttClient) {
  for (const panel of cfg.panels || []) {
    const ts = panel.time_sync;
    if (!ts || !ts.enabled || !ts.topic) continue;

    if (ts.source !== 'system') {
      // "loxone" ist im Schema als zukünftige Option vorgesehen (Zeit vom
      // Miniserver statt vom LoxBerry-System), aber noch nicht gebaut —
      // klare Meldung statt stillem Nichtstun, damit eine Fehlkonfiguration
      // nicht unbemerkt bleibt.
      console.warn(`[time_sync] Panel "${panel.name}": source "${ts.source}" ist nicht implementiert (nur "system") — übersprungen`);
      continue;
    }

    const publish = () => {
      if (!mqttClient.connected) return;
      mqttClient.publish(ts.topic, new Date().toISOString(), { qos: 0, retain: false });
    };

    console.log(`[time_sync] Panel "${panel.name}": System-Uhrzeit → ${ts.topic} (alle ${TIME_SYNC_INTERVAL_MS / 1000}s)`);
    // Sofort einmal bei jedem (Re-)Connect, damit das Panel nicht bis zu
    // TIME_SYNC_INTERVAL_MS auf die erste Nachricht nach einem Bridge-
    // Neustart warten muss — gleiches Muster wie subscribeLoxCmd() weiter
    // unten in main().
    mqttClient.on('connect', publish);
    setInterval(publish, TIME_SYNC_INTERVAL_MS);
  }
}

function setupAudioZones(cfg, mqttClient) {
  const zones = []; // { topicBase, host, httpPort, zoneNum, panelName, getCtrl }

  for (const panel of cfg.panels || []) {
    const host = panel.audioserver_host;
    const zoneNum = panel.audioserver_zone;
    const topicBase = panel.audio_zone_topic;
    if (!host || zoneNum === undefined || zoneNum === null || !topicBase) continue;

    const wsPort = panel.audioserver_ws_port || 7091;
    const httpPort = panel.audioserver_http_port || 7090;
    console.log(`[audio] Panel "${panel.name}": Zone ${zoneNum} @ ${host} <-> ${topicBase}`);

    const client = getAudioserverClient(host, wsPort);
    // audioserver.js dedupt nur den GESAMTEN State — da "time" (Elapsed)
    // real jede Sekunde hochzählt, gilt der State immer als "geändert" und
    // ein 'zone'-Event kommt jede Sekunde neu rein. Ohne die Prüfung unten
    // würden dabei auch Titel/Artist/Album/Cover/State/Volume/Source jede
    // Sekunde erneut publiziert, obwohl die sich gar nicht geändert haben
    // (auf Hardware beobachtet, 2026-09-10: 8 MQTT-Messages/Sekunde statt 2).
    // Deshalb hier zusätzlich pro Feld gegen den zuletzt publizierten Wert
    // vergleichen — nur Elapsed/Duration ticken bewusst immer mit.
    let lastPublished = {};
    // Letzter Zonen-Zustand, auch ohne Broker gemerkt (gleiches Problem wie
    // bei publishState(): eine Änderung während eines MQTT-Aussetzers käme
    // sonst nie an, z.B. Pause - danach tickt nichts mehr nach).
    let lastZoneState = null;
    client.on('zone', (pid, state) => {
      if (String(pid) !== String(zoneNum)) return;
      lastZoneState = state;
      if (!mqttClient.connected) return;
      publishZone(state);
    });
    mqttClient.on('connect', () => {
      lastPublished = {};
      if (client.connected && lastZoneState) {
        publishZone(lastZoneState);
      } else if (!client.connected) {
        lastPublished.online = '0';
        mqttClient.publish(`${topicBase}/server/online`, '0', { qos: 0, retain: true });
      }
    });
    function publishZone(state) {
      const publishIfChanged = (key, topic, value, retain = true) => {
        if (lastPublished[key] === value) return;
        lastPublished[key] = value;
        mqttClient.publish(topic, String(value), { qos: 0, retain });
      };
      publishIfChanged('source', `${topicBase}/source/name`,   state.station || state.name);
      // Zonenname (z.B. "Esszimmer") - eigenes Topic, getrennt von
      // source/name (Radiosender/Quelle) - zeigt oben rechts im Widget an
      // (lbl_AudioZoneName/_ov, siehe mqtt_router.yaml topic==base+"/name").
      //
      // Bug 2026-11-20 (per MQTT-Broker-Dump + "nach Bridge-Neustart ging's
      // kurz wieder"-Beobachtung gefunden): Sonn Core schickt "name" offenbar
      // nur im ERSTEN Zone-Event nach dem Verbinden als volle Momentaufnahme,
      // spätere Sekunden-Ticks ("Spielzeit senden") sind Deltas ohne "name"
      // (state.name dann ""). publishIfChanged sah das als "Änderung" (zuvor
      // "Esszimmer", jetzt "") und hat den korrekten retained-Wert SOFORT
      // wieder mit einem leeren String überschrieben - nur das kurze Fenster
      // direkt nach einem Bridge-Neustart (vor dem nächsten Tick) zeigte den
      // richtigen Namen. Publiziert jetzt nur noch, wenn state.name wirklich
      // etwas enthält - ein leerer Tick behält den zuletzt bekannten Namen.
      if (state.name) publishIfChanged('zonename', `${topicBase}/name`, state.name);
      publishIfChanged('title',  `${topicBase}/track/title`,   state.title);
      publishIfChanged('artist', `${topicBase}/track/artist`,  state.artist);
      publishIfChanged('album',  `${topicBase}/track/album`,   state.album);
      // unwrapSonnCoreImgcache(): state.cover kann, genau wie coverurl in
      // getRoomFavorites() unten, hinter Sonn Cores /imgcache/-Wrapper
      // stecken (siehe Kommentar dort) - ohne Unwrap bekäme cover_proxy.php
      // auch fürs AKTUELL LAUFENDE Stück einen 502, nicht nur für Favoriten.
      // Bug 2026-12-03: dieser zweite Anwendungsfall fehlte in der ersten
      // Fassung des Fixes.
      publishIfChanged('cover',  `${topicBase}/track/coverUrl`, unwrapSonnCoreImgcache(state.cover));
      publishIfChanged('state',  `${topicBase}/state`,         state.playing ? 'playing' : 'paused');
      publishIfChanged('volume', `${topicBase}/volume`,        state.volume);
      publishIfChanged('online', `${topicBase}/server/online`, '1');
      // duration bleibt über den ganzen Track gleich — nur bei echtem
      // Wechsel (neuer Track) neu publizieren, nicht jede Sekunde mit.
      publishIfChanged('duration', `${topicBase}/duration`, state.duration, false);
      // position dagegen bewusst IMMER publizieren (tickt jede Sekunde
      // real hoch) — Firmware erwartet "position", nicht "elapsed" (siehe
      // mqtt_router.yaml topic==base+"/position" — Fortschrittsbalken).
      mqttClient.publish(`${topicBase}/position`, String(state.time), { qos: 0, retain: false });
    }

    // Eigenes Online/Offline-Signal statt des bisherigen Topic_AudioPrefix-
    // Wegs (den nur Sonn Cores natives Publishing bedient hatte — unsere
    // Bridge kannte den zugehörigen Prefix bisher gar nicht und hat da nie
    // etwas publiziert). Unter demselben audio_zone_topic-Stamm statt einem
    // eigenen Server-weiten Prefix: pro Panel/Zone eigenes Flag, dafür kein
    // zusätzliches Config-Feld nötig — sieht die Firmware jetzt zusätzlich
    // zu ap+"server/online" (siehe mqtt_router.yaml).
    client.on('close', () => {
      if (!mqttClient.connected) return;
      lastPublished.online = '0';
      mqttClient.publish(`${topicBase}/server/online`, '0', { qos: 0, retain: true });
    });

    // ── Raumfavoriten: Auth+Fallback-Steuerkanal (audioserver_auth.js) ──────
    // Auf Hardware verifiziert (2026-09-28) gegen Sonn Core UND einen echten
    // Loxone-Audioserver V2: secure/authenticate + getroomfavs + roomfav/play
    // funktionieren auf beiden identisch. panel.audioserver_msno ist die
    // general.json-Nummer/der Name des Miniservers, der für DIESE
    // Audioserver-Box das JWT ausstellt — kann vom für den Rest der Bridge
    // genutzten cfg.loxone.msno abweichen (z.B. mehrere Kunden-Miniserver auf
    // einer LoxBerry). Ohne audioserver_msno bleibt die Zone einfach ohne
    // Favoriten — Zustand/Play/Pause/Volume oben sind davon unberührt.
    const audioMsno = panel.audioserver_msno || (cfg.loxone && cfg.loxone.msno);
    let msConn = null;
    if (audioMsno) {
      try {
        msConn = loadMiniserverConn(audioMsno);
      } catch (e) {
        console.warn(`[audio] Panel "${panel.name}": Miniserver #${audioMsno} für Favoriten nicht ladbar (${e.message}) — Favoriten-Feature bleibt für diese Zone aus`);
      }
    }

    // getCtrl() statt eines einmalig gecachten Clients (Bug 2026-11-19, auf
    // Hardware beobachtet): getAudioserverControlClient()/seine Registry
    // ersetzt einen geschlossenen Client eigentlich automatisch durch einen
    // frischen (siehe Kommentar dort) — das griff hier aber nie, weil der
    // Client früher EINMAL beim Zonen-Setup geholt und als "ctrl" dauerhaft
    // im Closure gehalten wurde. Fiel die WS-Verbindung zur Box irgendwann
    // weg (Boxneustart/Netz-Hänger), blieb "ctrl" für den Rest der Bridge-
    // Laufzeit auf dem toten Client stehen: authenticated=false (vom
    // ws-"close"-Handler gesetzt), authFailReason aber noch der ALTE Wert
    // "null" von der ursprünglich erfolgreichen Anmeldung — Favoriten gingen
    // dauerhaft nicht mehr ("Box unterstützt secure/authenticate nicht
    // (null)" alle FAVORITES_REFRESH_MS), bis die Bridge komplett neu
    // gestartet wurde. Mit getCtrl() läuft bei jedem Zugriff wieder die
    // Registry-Prüfung mit, die einen geschlossenen Client ersetzt.
    const getCtrl = () => (msConn ? getAudioserverControlClient(host, wsPort, msConn) : null);

    // publishFavorites bewusst außerhalb des "if (msConn)"-Blocks deklariert
    // (als No-Op falls kein msConn) — der MQTT-Handler unten (case
    // 'favorites_refresh') ruft dieselbe Funktion über zone.publishFavorites
    // auf, wenn die Firmware beim Öffnen des Favoriten-Overlays aktiv ein
    // frisches Update anfordert (statt bis zu 10 Minuten auf den nächsten
    // Timer-Tick zu warten).
    let publishFavorites = async () => {};
    if (msConn) {
      publishFavorites = async () => {
        const ctrl = getCtrl();
        try {
          const authenticated = await ctrl.ready();
          if (!authenticated) {
            console.warn(`[audio] Panel "${panel.name}": Box unterstützt secure/authenticate nicht (${ctrl.authFailReason}) — keine Favoriten für diese Zone`);
            return;
          }
          const items = await ctrl.getRoomFavorites(zoneNum);
          const itemsOut = items.map((it) => ({ ...it, coverurl: unwrapSonnCoreImgcache(it.coverurl) }));
          if (mqttClient.connected) {
            mqttClient.publish(`${topicBase}/favorites`, JSON.stringify({ items: itemsOut }), { qos: 0, retain: true });
          }
        } catch (e) {
          console.warn(`[audio] Panel "${panel.name}": Favoriten-Abfrage fehlgeschlagen: ${e.message}`);
        }
      };
      publishFavorites();
      setInterval(publishFavorites, FAVORITES_REFRESH_MS);
    }

    zones.push({ topicBase, host, httpPort, zoneNum, panelName: panel.name, getCtrl, publishFavorites });
  }

  if (zones.length === 0) return;

  // Re-Abo bei jedem (Re-)Connect, analog zum bestehenden loxCmdTopic-Muster
  // weiter unten in main().
  mqttClient.on('connect', () => {
    for (const z of zones) {
      const cmdTopic = `${z.topicBase}/set/+`;
      mqttClient.subscribe(cmdTopic, { qos: 0 }, (err) => {
        if (err) console.error(`[audio] Abo von ${cmdTopic} fehlgeschlagen:`, err.message);
        else console.log(`[audio] Panel-Kommandos abonniert: ${cmdTopic}`);
      });
    }
  });

  // Kommando-Topics/Payloads exakt wie von der Firmware publiziert (siehe
  // MiraiPanel-LCD MiraiPanel.yaml audio_http_play/pause/next/prev/vol_up/
  // vol_down — "von Sonn Core dokumentierte MQTT-Transportbefehle") — hier
  // 1:1 auf die klassische Port-7090-Route gemappt statt auf Sonn Cores
  // eigenes MQTT-Handling.
  mqttClient.on('message', (topic, message, packet) => {
    const zone = zones.find((z) => topic.startsWith(`${z.topicBase}/set/`));
    if (!zone) return;
    // Ein retained /set/ würde nach jedem (Re-)Connect erneut ausgeführt.
    if (packet && packet.retain) {
      console.warn(`[audio] Retained-Befehl ignoriert: ${topic}`);
      return;
    }
    const sub = topic.substring(`${zone.topicBase}/set/`.length);
    const payload = message.toString();
    let cmdPath;
    switch (sub) {
      case 'state':    cmdPath = payload === 'playing' ? 'play' : 'pause'; break;
      // "next"/"prev" (Miniserver-jdev/sps/io-Namen, siehe Kommentar oben)
      // waren für DIESE Route falsch geraten — die Box beantwortet JEDEN
      // Pfad mit HTTP 200 und einem leeren "<name>_result":[] (Echo-
      // Handler ohne Validierung), ohne dass etwas passiert. Auf Hardware
      // verifiziert (2026-09-11, per curl + Loxone-App-Beobachtung):
      // "queueplus"/"queueminus" schalten den Titel wirklich um UND liefern
      // ein gefülltes "<name>_result":{"action":"..."} statt eines leeren
      // Arrays — das lässt sich als Signal für "echtes Kommando erkannt"
      // nutzen, siehe echte openapi.yaml-Doku (mr-manuel/Loxone_api_
      // documentation), "Zone Queue"-Endpunkte.
      case 'next':     cmdPath = 'queueplus';  break;
      case 'previous': cmdPath = 'queueminus'; break;
      case 'volume': {
        const vol = Math.max(0, Math.min(100, parseInt(payload, 10) || 0));
        cmdPath = `volume/${vol}`;
        break;
      }
      // Favorit abspielen läuft NICHT über die klassische HTTP-7090-Route
      // (dort auf Hardware verifiziert: reiner Echo-Handler, kein echter
      // Effekt, siehe Kommentar oben), sondern über den authentifizierten
      // WS-Kanal (audioserver_auth.js) — deshalb eigener Zweig mit eigenem
      // return statt cmdPath/sendAudioserverCommand.
      case 'favorite': {
        const ctrl = zone.getCtrl();
        if (!ctrl) {
          console.warn(`[audio] "favorite" Kommando ignoriert (${zone.panelName}): kein Miniserver für Favoriten konfiguriert (panel.audioserver_msno)`);
          return;
        }
        ctrl.playRoomFavorite(zone.zoneNum, payload)
          .then((res) => console.log(`[audio] Favorit ${payload} auf Zone ${zone.zoneNum} (${zone.panelName}):`, JSON.stringify(res.roomfav_result)))
          .catch((e) => console.warn(`[audio] Favorit ${payload} abspielen fehlgeschlagen (${zone.panelName}): ${e.message}`));
        return;
      }
      // Firmware fordert das beim Öffnen des Favoriten-Overlays aktiv an
      // (statt bis zu FAVORITES_REFRESH_MS auf den nächsten Timer-Tick zu
      // warten) — siehe MiraiPanel.yaml fetch_audio_favs.
      case 'favorites_refresh':
        zone.publishFavorites();
        return;
      default:
        console.warn(`[audio] Unbekanntes Kommando-Subtopic: ${sub} (${zone.panelName})`);
        return;
    }
    sendAudioserverCommand(zone.host, zone.httpPort, zone.zoneNum, cmdPath);
  });
}

// GET http://<host>:<port>/audio/<zone>/<cmdPath>. Achtung (auf Hardware
// verifiziert 2026-09-11): die Box beantwortet JEDEN Pfad mit HTTP 200 —
// auch frei erfundene Kommandos — über einen Echo-Handler ohne Validierung.
// HTTP 200 beweist also nicht, dass das Kommando etwas bewirkt hat. Einziger
// beobachtete Unterschied: ein echtes/erkanntes Kommando liefert ein
// GEFÜLLTES "<cmd>_result" (z.B. {"action":"queueplus"}), ein unbekanntes
// ein LEERES Array ("<cmd>_result":[]) — das hier als grobe Heuristik
// ausgewertet und geloggt, damit ein zukünftiger Tippfehler/falsch geratener
// Kommandoname nicht wieder stillschweigend nichts bewirkt.
function sendAudioserverCommand(host, port, zone, cmdPath) {
  const url = `http://${host}:${port}/audio/${zone}/${cmdPath}`;
  http.get(url, (res) => {
    let body = '';
    res.on('data', (chunk) => { body += chunk; });
    res.on('end', () => {
      console.log(`[audio] ${url} -> HTTP ${res.statusCode}`);
      try {
        const parsed = JSON.parse(body);
        const resultKey = Object.keys(parsed).find((k) => k.endsWith('_result'));
        const result = resultKey && parsed[resultKey];
        if (Array.isArray(result) && result.length === 0) {
          console.warn(`[audio] "${cmdPath}" liefert ein leeres Ergebnis zurück — vermutlich kein echtes Kommando (Box validiert Pfade nicht, siehe Kommentar)`);
        }
      } catch {
        // Antwort kein JSON — nicht weiter auswertbar, Statuscode oben reicht als Log.
      }
    });
  }).on('error', (e) => console.error(`[audio] Kommando fehlgeschlagen (${url}):`, e.message));
}

// ── Wallbox/EV-Laden (2026-12-17) ──────────────────────────────────────────
// Verbindet zwei fremde LoxBerry-Plugins zu einem festen mirai/wallbox/<n>/
// *-Schema fuers Panel: EaseeMQTT (Ladeleistung/-zustand der physischen
// Wallbox) + PolestarMQTT (Fahrzeug-SoC/Reichweite/Foto/Sonderladung).
// Architektur/Diskussion: siehe Plan quizzical-scribbling-cosmos.md.
//
// Automatische Fahrzeug-Zuordnung per Zeit-Korrelation: Easees API liefert
// KEIN VIN-/Fahrzeugfeld (nur "idTag" bei RFID-Nutzung, hier nicht im
// Einsatz, siehe developer.easee.com/docs/data-transfer) - die Wallbox weiss
// also nie, welches Auto angeschlossen ist. Verbindet sich eine Wallbox
// (pilot_mode A->B/C) UND wechselt im selben WALLBOX_MATCH_WINDOW_MS-Fenster
// GENAU EIN konfiguriertes Polestar-Fahrzeug von DISCONNECTED->CONNECTED,
// gilt das als Treffer (symmetrisch: die Reihenfolge der beiden Events ist
// egal, siehe attemptCorrelation()). Mehrere gleichzeitige Kandidaten auf
// einer der beiden Seiten -> bewusst KEINE Zuordnung statt geraten (siehe
// Log-Warnung) - der Slot zeigt dann "kein Fahrzeug zugeordnet" mit
// Fallback-Bild und nur einfachem Easee-Start/Stop.
const WALLBOX_SLOT_COUNT = 3;
const WALLBOX_MATCH_WINDOW_MS = 120 * 1000;

function setupWallbox(cfg, mqttClient) {
  const wb = cfg.wallbox;
  if (!wb || !Array.isArray(wb.slots) || wb.slots.length === 0) return;

  const easeePrefix = wb.easee_prefix || 'easee/';
  const polestarPrefix = wb.polestar_prefix || 'polestar/';
  const vehicles = wb.vehicles || [];

  // Laufzeit-Zustand pro Slot (Index 0..2 = Slot 1..3).
  const slotState = [];
  for (let i = 0; i < WALLBOX_SLOT_COUNT; i++) {
    slotState.push({ slot: wb.slots[i] || null, pilotMode: null, powerKw: 0 });
  }
  // vehicleId -> { connStatus, socPct, rangeKm, chargingStatusName, powerWatts, imageUrl }
  const vehicleState = new Map();
  for (const v of vehicles) vehicleState.set(v, {});

  const slotVehicle = new Map(); // Slot-Index (0-2) -> vehicleId — die eigentliche Zuordnung
  const recentWallboxOpen = new Set(); // Slot-Indizes im offenen 120s-Fenster
  const recentVehicleOpen = new Set(); // vehicleIds im offenen 120s-Fenster
  const wallboxTimers = new Map();
  const vehicleTimers = new Map();

  // PHP (wallbox_image.php) kann kein MQTT lesen — kleine JSON-Cache-Datei,
  // gleiches Muster wie cacheStructure()/lox_structure.json weiter unten.
  const WALLBOX_STATE_FILE = path.join(PATHS.data, 'wallbox_state.json');
  function persistWallboxState() {
    const out = {};
    for (let i = 0; i < WALLBOX_SLOT_COUNT; i++) {
      const vehicleId = slotVehicle.get(i);
      out[i + 1] = vehicleId
        ? { vehicleId, imageUrl: (vehicleState.get(vehicleId) || {}).imageUrl || null }
        : null;
    }
    try {
      fs.mkdirSync(PATHS.data, { recursive: true });
      fs.writeFileSync(WALLBOX_STATE_FILE, JSON.stringify(out));
    } catch (e) {
      console.warn('[wallbox] wallbox_state.json konnte nicht geschrieben werden:', e.message);
    }
  }

  function publishSlot(idx) {
    if (!mqttClient.connected) return;
    const n = idx + 1;
    const s = slotState[idx];
    const vehicleId = slotVehicle.get(idx);
    const v = vehicleId ? (vehicleState.get(vehicleId) || {}) : null;
    const hasWallbox = !!(s.slot && s.slot.easee_charger_id);
    const hasVehicle = !!vehicleId;
    // Easees pilot_mode ist der IEC-61851-Zustandsbuchstabe: "A" = kein
    // Fahrzeug angeschlossen, alles andere (B/C/D) = angeschlossen.
    const easeeConnected = !!s.pilotMode && s.pilotMode !== 'A';

    let statusText, socPct, rangeKm, powerKw, plugConnected, charging, vehicleName;
    if (hasVehicle) {
      // Polestars eigene, reichhaltigere Daten bevorzugen, sobald ein
      // Fahrzeug zugeordnet ist (statt der rohen Easee-Werte).
      const connStatus = v.connStatus || '';
      plugConnected = connStatus === 'CONNECTED';
      charging = v.chargingStatusName === 'CHARGING';
      statusText = v.chargingStatusName || (plugConnected ? 'Verbunden' : 'Kein Fahrzeug');
      socPct = v.socPct != null ? v.socPct : '';
      rangeKm = v.rangeKm != null ? v.rangeKm : '';
      powerKw = v.powerWatts != null ? (v.powerWatts / 1000) : s.powerKw;
      vehicleName = v.vin || '';
    } else {
      plugConnected = easeeConnected;
      charging = easeeConnected && s.powerKw > 0;
      statusText = !easeeConnected ? 'Kein Fahrzeug' : (s.powerKw > 0 ? 'Lädt' : 'Verbunden');
      socPct = '';
      rangeKm = '';
      powerKw = s.powerKw;
      vehicleName = '';
    }

    const base = `mirai/wallbox/${n}/state/`;
    const pub = (field, val) => mqttClient.publish(base + field, String(val), { qos: 0, retain: true });
    pub('has_wallbox',    hasWallbox ? '1' : '0');
    pub('has_vehicle',    hasVehicle ? '1' : '0');
    pub('vehicle_name',   vehicleName);
    pub('soc_pct',        socPct);
    pub('range_km',       rangeKm);
    pub('status_text',    statusText);
    pub('power_kw',       powerKw);
    pub('plug_connected', plugConnected ? '1' : '0');
    pub('charging',       charging ? '1' : '0');
  }

  // Symmetrischer Korrelations-Check — egal ob zuerst die Wallbox oder
  // zuerst das Fahrzeug "verbunden" meldet, beide Seiten rufen dieselbe
  // Funktion auf. Nur bereits zugeordnete Slots/Fahrzeuge werden
  // ausgeschlossen, damit ein drittes Fahrzeug nicht versehentlich einen
  // schon zugeordneten Slot "stiehlt".
  function attemptCorrelation() {
    const assignedVehicles = new Set(slotVehicle.values());
    const freeSlots = [...recentWallboxOpen].filter((i) => !slotVehicle.has(i));
    const freeVehicles = [...recentVehicleOpen].filter((v) => !assignedVehicles.has(v));

    if (freeSlots.length === 1 && freeVehicles.length === 1) {
      const idx = freeSlots[0], vehicleId = freeVehicles[0];
      slotVehicle.set(idx, vehicleId);
      recentWallboxOpen.delete(idx);
      recentVehicleOpen.delete(vehicleId);
      clearTimeout(wallboxTimers.get(idx));
      clearTimeout(vehicleTimers.get(vehicleId));
      console.log(`[wallbox] Slot ${idx + 1} <-> Fahrzeug "${vehicleId}" automatisch zugeordnet (Zeit-Korrelation)`);
      persistWallboxState();
      publishSlot(idx);
    } else if (freeSlots.length > 1 || freeVehicles.length > 1) {
      console.warn(`[wallbox] Zeit-Korrelation mehrdeutig (${freeSlots.length} Wallbox(en)/${freeVehicles.length} Fahrzeug(e) gleichzeitig verbunden) — keine automatische Zuordnung`);
    }
  }

  function openWallboxWindow(idx) {
    recentWallboxOpen.add(idx);
    clearTimeout(wallboxTimers.get(idx));
    wallboxTimers.set(idx, setTimeout(() => recentWallboxOpen.delete(idx), WALLBOX_MATCH_WINDOW_MS));
    attemptCorrelation();
  }
  function openVehicleWindow(vehicleId) {
    recentVehicleOpen.add(vehicleId);
    clearTimeout(vehicleTimers.get(vehicleId));
    vehicleTimers.set(vehicleId, setTimeout(() => recentVehicleOpen.delete(vehicleId), WALLBOX_MATCH_WINDOW_MS));
    attemptCorrelation();
  }

  function clearSlotVehicle(idx, reason) {
    if (!slotVehicle.has(idx)) return;
    console.log(`[wallbox] Slot ${idx + 1}: Fahrzeug-Zuordnung aufgehoben (${reason})`);
    slotVehicle.delete(idx);
    persistWallboxState();
    publishSlot(idx);
  }

  mqttClient.on('connect', () => {
    for (let i = 0; i < WALLBOX_SLOT_COUNT; i++) {
      const slot = slotState[i].slot;
      if (!slot || !slot.easee_charger_id) continue;
      const base = easeePrefix + slot.easee_charger_id + '/state/';
      for (const f of ['opmode', 'pilot_mode', 'power_kw', 'cable_locked', 'error_code']) {
        mqttClient.subscribe(base + f, { qos: 0 });
      }
      mqttClient.subscribe(`mirai/wallbox/${i + 1}/cmd/+`, { qos: 0 });
    }
    for (const vehicleId of vehicles) {
      const base = polestarPrefix + vehicleId + '/';
      for (const f of [
        'battery/charge_level', 'battery/range_km',
        'battery/charging_status_name', 'battery/charger_connection_status_name',
        'battery/power_watts', 'info/vin', 'info/image_url',
      ]) {
        mqttClient.subscribe(base + f, { qos: 0 });
      }
    }
    console.log(`[wallbox] ${wb.slots.filter(Boolean).length} Wallbox(en), ${vehicles.length} Fahrzeug(e) zur Korrelation abonniert`);
    for (let i = 0; i < WALLBOX_SLOT_COUNT; i++) if (slotState[i].slot) publishSlot(i);
  });

  mqttClient.on('message', (topic, message, packet) => {
    const payload = message.toString();

    // Easee-Wallbox-States
    for (let i = 0; i < WALLBOX_SLOT_COUNT; i++) {
      const slot = slotState[i].slot;
      if (!slot || !slot.easee_charger_id) continue;
      const base = easeePrefix + slot.easee_charger_id + '/state/';
      if (!topic.startsWith(base)) continue;
      const field = topic.substring(base.length);
      const s = slotState[i];
      if (field === 'pilot_mode') {
        const wasConnected = !!s.pilotMode && s.pilotMode !== 'A';
        s.pilotMode = payload;
        const nowConnected = payload !== 'A';
        if (!wasConnected && nowConnected) openWallboxWindow(i);
        else if (wasConnected && !nowConnected) clearSlotVehicle(i, 'Wallbox getrennt');
      } else if (field === 'power_kw') {
        s.powerKw = parseFloat(payload) || 0;
      } else if (field !== 'cable_locked' && field !== 'error_code') {
        return; // opmode roh nicht separat gebraucht (pilot_mode reicht als Signal)
      }
      publishSlot(i);
      return;
    }

    // Polestar-Fahrzeugdaten — werden fuer ALLE konfigurierten Fahrzeuge
    // beobachtet, auch wenn gerade keinem Slot zugeordnet (Grundlage der
    // Zeit-Korrelation oben).
    for (const vehicleId of vehicles) {
      const base = polestarPrefix + vehicleId + '/';
      if (!topic.startsWith(base)) continue;
      const field = topic.substring(base.length);
      const v = vehicleState.get(vehicleId) || {};
      vehicleState.set(vehicleId, v);
      let touchesImage = false;
      if (field === 'battery/charge_level') v.socPct = parseFloat(payload);
      else if (field === 'battery/range_km') v.rangeKm = parseFloat(payload);
      else if (field === 'battery/charging_status_name') v.chargingStatusName = payload;
      else if (field === 'battery/power_watts') v.powerWatts = parseFloat(payload);
      else if (field === 'info/vin') v.vin = payload;
      else if (field === 'info/image_url') { v.imageUrl = payload; touchesImage = true; }
      else if (field === 'battery/charger_connection_status_name') {
        const was = v.connStatus;
        v.connStatus = payload;
        if (was !== 'CONNECTED' && payload === 'CONNECTED') {
          openVehicleWindow(vehicleId);
        } else if (was === 'CONNECTED' && payload !== 'CONNECTED') {
          for (const [idx, vid] of slotVehicle.entries()) {
            if (vid === vehicleId) clearSlotVehicle(idx, `Fahrzeug "${vehicleId}" getrennt`);
          }
        }
      } else {
        return;
      }
      if (touchesImage) persistWallboxState();
      for (const [idx, vid] of slotVehicle.entries()) if (vid === vehicleId) publishSlot(idx);
      return;
    }

    // Panel-Kommandos: mirai/wallbox/<n>/cmd/<action>
    const cmdMatch = topic.match(/^mirai\/wallbox\/([1-3])\/cmd\/([a-z_]+)$/);
    if (!cmdMatch) return;
    // Nur bei Kommandos: die Easee-/Polestar-States oben sind absichtlich
    // retained und müssen weiter ausgewertet werden.
    if (packet && packet.retain) {
      console.warn(`[wallbox] Retained-Befehl ignoriert: ${topic}`);
      return;
    }
    const idx = Number(cmdMatch[1]) - 1;
    const action = cmdMatch[2];
    const slot = slotState[idx].slot;
    if (!slot || !slot.easee_charger_id) {
      console.warn(`[wallbox] cmd '${action}' für Slot ${idx + 1} ignoriert — keine Wallbox konfiguriert`);
      return;
    }
    if (action === 'start' || action === 'stop') {
      mqttClient.publish(`${easeePrefix}${slot.easee_charger_id}/cmd/${action}`, payload || '1', { qos: 1 });
      return;
    }
    if (action === 'target_soc' || action === 'amp_limit' || action === 'charge_now' || action === 'charge_stop') {
      const vehicleId = slotVehicle.get(idx);
      if (!vehicleId) {
        console.warn(`[wallbox] cmd '${action}' für Slot ${idx + 1} ignoriert — kein Fahrzeug zugeordnet (Sonderladung braucht ein per Zeit-Korrelation erkanntes Polestar-Fahrzeug)`);
        return;
      }
      mqttClient.publish(`${polestarPrefix}${vehicleId}/cmd/${action}`, payload, { qos: 1 });
      return;
    }
    console.warn(`[wallbox] Unbekannter cmd '${action}' für Slot ${idx + 1} ignoriert`);
  });
}

// ── Loxone Binary-Protokoll: UUID aus 16 Bytes rekonstruieren ──
// Loxone speichert UUIDs als: D1(4 Byte LE) + D2(2 Byte LE) + D3(2 Byte LE) + D4(8 Byte BE)
// Beispiel: "1236c0e4-0251-4285-ffff825f2d0084ef"
function loxUuidFromBytes(buf) {
  const d1 = buf.readUInt32LE(0).toString(16).padStart(8, '0');
  const d2 = buf.readUInt16LE(4).toString(16).padStart(4, '0');
  const d3 = buf.readUInt16LE(6).toString(16).padStart(4, '0');
  const d4 = buf.slice(8, 16).toString('hex');
  return `${d1}-${d2}-${d3}-${d4}`;
}

// ── Haupt-Loop ─────────────────────────────────────────────
async function main() {
  console.log('[bridge] MiraiBridge startet');
  console.log('[bridge] CFG_FILE:', CFG_FILE);
  console.log('[bridge] PATHS.data:', PATHS.data);

  // Verbindungsdaten laden — hier, damit Fehler sauber in den Log kommen
  const loxConn  = loadMiniserverConn(cfg.loxone && cfg.loxone.msno);
  const mqttConn = loadMqttConn();
  console.log(`[bridge] Miniserver: ${loxConn.host}:${loxConn.port}`);
  console.log(`[bridge] MQTT-Broker: ${mqttConn.host}:${mqttConn.port}`);

  // Struktur-abhängiger Zustand. Wird beim Start (HTTP oder Cache) gesetzt und
  // bei JEDEM späteren Erhalt der Struktur über den WebSocket (Event
  // 'get_structure_file', kommt nach jeder erfolgreichen Authentifizierung)
  // neu aufgebaut. Früher wurde LoxAPP3.json nur einmal beim Start geholt: war
  // der Miniserver dann noch nicht erreichbar (z.B. nach Stromausfall), blieb
  // stateFilter dauerhaft leer und publishState() verwarf jeden Wert, obwohl
  // der WebSocket später sauber authentifiziert war.
  let loxStructure = null;
  let structureLive = false; // true = Struktur direkt vom Miniserver (nicht Cache)
  let msSerial = String(cfg.loxone.msno);
  let stateFilter = new Set();
  let mqttClient = null;
  let loxCmdTopic = null;
  // Wird in applyStructure() neu gebaut, wie stateFilter - braucht
  // loxStructure (states-UUIDs der Controls), siehe buildCommandAllowlist().
  let cmdAllowlist = new Set();

  const controlCount = cfg.panels.reduce((s, p) => s + Object.keys(p.controls || {}).length, 0);
  const globalCount  = Object.values(cfg.global || {}).filter(Boolean).length;
  const cachePath = path.join(PATHS.data, 'lox_structure.json');

  // Panel → Loxone: die Firmware schreibt (Sensor-Werte, Heizung-Sollwert,
  // Jalousie-Up/Down-Pulse etc.) immer auf "<Topic_LoxPrefix><ziel-uuid>/cmd"
  // (siehe MiraiPanel-LCD/MiraiPanel.yaml, z.B. RoomTemperature-Sensor-Handler).
  // Topic_LoxPrefix wird von uns selbst auf "mirai/lox/<serial>/" gesetzt
  // (siehe api.php build_topics/"lox_prefix"), die Bridge muss also genau
  // dieses Schema abonnieren, nicht ein eigenes. Wird bei geänderter Serial
  // (Fallback → echte Seriennummer) umgestellt.
  function subscribeLoxCmd() {
    if (!mqttClient || !mqttClient.connected) return;
    const wanted = `mirai/lox/${msSerial}/+/cmd`;
    if (loxCmdTopic && loxCmdTopic !== wanted) mqttClient.unsubscribe(loxCmdTopic);
    loxCmdTopic = wanted;
    mqttClient.subscribe(wanted, { qos: 0 }, (err) => {
      if (err) console.error(`[mqtt] Abo von ${wanted} fehlgeschlagen:`, err.message);
      else console.log(`[mqtt] Panel-Kommandos abonniert: ${wanted}`);
    });
  }

  function applyStructure(structure, source, live) {
    if (!structure || !structure.controls) return false;
    loxStructure = structure;
    if (live) structureLive = true;
    const oldSerial = msSerial;
    msSerial = (structure.msInfo && structure.msInfo.serialNr) || String(cfg.loxone.msno);
    stateFilter = buildStateFilter(cfg, structure);
    cmdAllowlist = buildCommandAllowlist(cfg, structure);
    console.log(`[bridge] Struktur aktiv (${source}): ${stateFilter.size} State-UUIDs aus ${controlCount} Controls + ${globalCount} globalen Werten, ${cmdAllowlist.size} Kommando-UUIDs erlaubt`);
    if (stateFilter.size > 0) {
      if (logLevel.enabled(logLevel.DEBUG)) {
        for (const uuid of stateFilter) console.log(`[topics] mirai/lox/${msSerial}/${uuid}`);
      }
    } else {
      console.warn('[bridge] Keine State-UUIDs — bitte Panel mit echten Loxone-Controls konfigurieren');
    }
    if (msSerial !== oldSerial) {
      console.warn(`[bridge] Miniserver-Seriennummer ${oldSerial} → ${msSerial}, MQTT-Abo wird umgestellt`);
      subscribeLoxCmd();
    }
    return true;
  }

  function cacheStructure(structure) {
    try {
      fs.mkdirSync(PATHS.data, { recursive: true });
      fs.writeFileSync(cachePath, JSON.stringify(structure, null, 2));
    } catch (e) {
      console.warn('[bridge] lox_structure.json konnte nicht geschrieben werden:', e.message);
    }
  }

  try {
    const fetched = await fetchLoxStructure(loxConn);
    console.log('[bridge] LoxAPP3.json geladen');
    cacheStructure(fetched);
    applyStructure(fetched, 'HTTP', true);
  } catch (e) {
    console.warn('[bridge] LoxAPP3.json nicht erreichbar:', e.message);
    // Fallback: zuletzt gecachte Struktur, damit Serial/Filter von Anfang an
    // stimmen. Sobald der WebSocket authentifiziert ist, ersetzt die Live-
    // Struktur diese (siehe 'get_structure_file' weiter unten).
    try {
      const cached = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
      if (applyStructure(cached, 'Cache', false)) {
        console.warn('[bridge] Verwende gecachte Struktur bis der Miniserver antwortet');
      }
    } catch (_) {
      console.warn('[bridge] Kein Struktur-Cache vorhanden — warte auf WebSocket-Struktur');
    }
  }

  // ── MQTT Client ──────────────────────────────────────────
  // Sicherheitsreview 2026-12-03 (M5): TLS nur, wenn cfg.mqtt.tls gesetzt
  // ist (siehe loadMqttConn()) - sonst exakt das bisherige Plaintext-
  // Verhalten. rejectUnauthorized bleibt true (keine Abkürzung über
  // ungeprüfte Zertifikate), minVersion verhindert veraltete TLS-Aushandlung.
  // mirai/bridge/status als Last Will (retained): zeigt in Loxone sofort
  // "offline", sobald der Prozess stirbt oder die MQTT-Verbindung abreißt,
  // ohne dass die Bridge selbst noch etwas senden muss (Nutzer-Vorschlag
  // 2026-12-15, Vorbild EaseeMQTT-Plugin, siehe bridge.go Connect()).
  const BRIDGE_STATUS_TOPIC    = 'mirai/bridge/status';
  const BRIDGE_HEARTBEAT_TOPIC = 'mirai/bridge/heartbeat';
  const BRIDGE_HEARTBEAT_INTERVAL_MS = 60000;
  const CA_RETRY_MS = 30000;

  const mqttOpts = {
    host:     mqttConn.host,
    port:     mqttConn.port,
    username: mqttConn.user,
    password: mqttConn.pass,
    clientId: 'mirai-bridge',
    clean:    true,
    reconnectPeriod: 5000,
    will: { topic: BRIDGE_STATUS_TOPIC, payload: 'offline', qos: 1, retain: true },
  };
  // Ein fehlendes/nicht lesbares Zertifikat (z.B. nach dem data/plugins/-
  // Verlust bei einem Update, siehe preupgrade.sh/postroot.sh) darf weder
  // die ganze Bridge abstürzen lassen (die Miniserver-Verbindung ist davon
  // unabhängig) noch auf Klartext zurückfallen: das CONNECT-Paket enthält
  // Benutzer und Passwort und ginge sonst offen über die Leitung, auch wenn
  // der Broker danach ablehnt. Deshalb TLS-Optionen immer setzen, ohne
  // Zertifikat gar nicht verbinden und regelmäßig erneut nach der Datei
  // suchen.
  let caMissing = false;
  if (mqttConn.tls) {
    mqttOpts.protocol = 'mqtts';
    mqttOpts.rejectUnauthorized = true;
    mqttOpts.minVersion = 'TLSv1.2';
    try {
      mqttOpts.ca = fs.readFileSync(mqttConn.caFile);
    } catch (e) {
      caMissing = true;
      mqttOpts.manualConnect = true;
      console.error(`[mqtt] TLS aktiviert, aber CA-Zertifikat nicht lesbar (${mqttConn.caFile}): ${e.message} — keine Broker-Verbindung, bis das Zertifikat in der MiraiBridge-Weboberfläche hochgeladen ist (Prüfung alle ${CA_RETRY_MS / 1000}s). Die Miniserver-Verbindung läuft weiter.`);
    }
  }
  mqttClient = mqtt.connect(mqttOpts);
  if (caMissing) {
    const caTimer = setInterval(() => {
      let ca;
      try { ca = fs.readFileSync(mqttConn.caFile); } catch (_) { return; }
      clearInterval(caTimer);
      mqttClient.options.ca = ca;
      console.log('[mqtt] CA-Zertifikat gefunden, verbinde mit Broker');
      if (!mqttClient.connected && !mqttClient.reconnecting) mqttClient.connect();
    }, CA_RETRY_MS);
  }

  // Herzschlag (Unix-Zeit, NICHT retained — ein alter Wert darf nach einem
  // Absturz nicht wie ein Lebenszeichen aussehen, siehe EaseeMQTT-Plugin).
  // Kommt bewusst nur, wenn ZUSÄTZLICH zur Broker-Verbindung auch die
  // Miniserver-WS-Verbindung authentifiziert ist (loxAuthorized, siehe unten
  // bei loxApi.on('authorized'/'close')) — die Bridge ist ohne Miniserver für
  // Panels/Loxone nutzlos, auch wenn MQTT selbst noch steht. "loxAuthorized"
  // wird erst weiter unten deklariert; das ist unkritisch, da dieser Callback
  // erst asynchron (Broker-Antwort bzw. Timer) nach Ablauf von main() feuert.
  function publishBridgeHeartbeat() {
    if (!mqttClient.connected || !loxAuthorized) return;
    mqttClient.publish(BRIDGE_HEARTBEAT_TOPIC, String(Math.floor(Date.now() / 1000)), { qos: 0, retain: false });
  }
  setInterval(publishBridgeHeartbeat, BRIDGE_HEARTBEAT_INTERVAL_MS);

  // Echter Audioserver / Sonn Core: reines IP+Zone-Routing, unabhängig von
  // der Loxone-Struktur (siehe setupAudioZones()-Kommentar) — registriert
  // bei Bedarf eigene 'connect'/'message'-Listener auf mqttClient, no-op
  // falls kein Panel audioserver_host/audioserver_zone konfiguriert hat.
  setupAudioZones(cfg, mqttClient);

  // Zeitsynchronisation fürs Panel — ebenfalls unabhängig von der Loxone-
  // Struktur, registriert bei Bedarf einen eigenen periodischen Publish,
  // no-op falls kein Panel "time_sync" konfiguriert hat. Siehe setupTimeSync().
  setupTimeSync(cfg, mqttClient);

  // Wallbox/EV-Laden (Easee + Polestar) — ebenfalls unabhängig von der
  // Loxone-Struktur, no-op falls kein cfg.wallbox konfiguriert ist.
  // Siehe setupWallbox().
  setupWallbox(cfg, mqttClient);

  // Freie Weiterleitungen (cfg.custom_topics), siehe custom_topics.js.
  const customTopics = setupCustomTopics(cfg, mqttClient, sendToLoxone);

  // Abo (neu) setzen bei jedem (Re-)Connect — clean:true, Session-State geht
  // beim Reconnect verloren. Siehe subscribeLoxCmd() weiter oben.
  mqttClient.on('connect', () => {
    console.log('[mqtt] Verbunden mit Broker');
    mqttClient.publish(BRIDGE_STATUS_TOPIC, 'online', { qos: 1, retain: true });
    subscribeLoxCmd();
    republishStates();
    publishBridgeHeartbeat();
  });

  // Panel → Loxone: nur UUIDs, die in bridge.json als Panel-Control (oder
  // sleep_cmd_uuid) konfiguriert sind, dürfen etwas schalten (cmdAllowlist,
  // siehe buildCommandAllowlist()) - jeder MQTT-Client am Broker könnte
  // sonst beliebige Loxone-UUIDs mit den Admin-Rechten der Bridge schalten.
  mqttClient.on('message', (topic, message, packet) => {
    // Audio-Topics (mirai/audio/...) behandelt setupAudioZones() selbst.
    if (!topic.startsWith('mirai/lox/')) return;
    const cmdMatch = topic.match(/^mirai\/lox\/([^/]+)\/([^/]+)\/cmd$/);
    if (!cmdMatch) {
      console.warn(`[cmd] Unerwartetes Topic ignoriert: ${topic}`);
      return;
    }
    // Ein retained /cmd würde nach jedem (Re-)Connect erneut schalten.
    if (packet && packet.retain) {
      console.warn(`[cmd] Retained-Befehl ignoriert: ${topic} = ${message.toString().substring(0, 40)}`);
      return;
    }
    if (cmdMatch[1] !== msSerial) {
      console.warn(`[cmd] Serial-Mismatch ignoriert: ${topic} (erwartet ${msSerial})`);
      return;
    }
    const targetUuid = cmdMatch[2].toLowerCase();
    if (!cmdAllowlist.has(targetUuid)) {
      console.warn(`[cmd] UUID nicht als Panel-Control in bridge.json konfiguriert, verworfen: ${targetUuid}`);
      return;
    }
    sendToLoxone(cmdMatch[2], message.toString());
  });

  // ── Loxone WebSocket: eigene Implementierung (Token-Auth + Binary-Parser) ─
  // Kein externes Loxone-Paket — alles selbst implementiert, nur 'ws' + built-in
  // 'crypto' nötig.

  const publishedOnce = new Set();
  // Letzter Wert je State-UUID, auch ohne Broker-Verbindung gemerkt: sonst
  // ginge eine Loxone-Änderung während eines MQTT-Aussetzers verloren und am
  // Broker bliebe der alte retained-Wert stehen. republishStates() schickt
  // beim (Re-)Connect alles erneut.
  const lastStateValue = new Map();
  function republishStates() {
    for (const [key, value] of lastStateValue) {
      if (stateFilter.has(key)) mqttClient.publish(`mirai/lox/${msSerial}/${key}`, value, { qos: 0, retain: true });
    }
  }
  function publishState(uuid, value) {
    const key = uuid.toLowerCase();
    if (!stateFilter.has(key)) return;
    lastStateValue.set(key, String(value));
    if (!mqttClient.connected) return;
    const topic = `mirai/lox/${msSerial}/${key}`;
    mqttClient.publish(topic, String(value), { qos: 0, retain: true });
    if (!publishedOnce.has(key)) {
      publishedOnce.add(key);
      if (logLevel.enabled(logLevel.DEBUG)) console.log(`[state] ${topic} = ${String(value).substring(0, 80)}`);
    }
  }

  // ── Loxone via node-lox-ws-api (Token-Enc = RSA+AES, identisch zu lox2mqtt) ─
  const LoxoneAPI = require('node-lox-ws-api');

  const loxApi = new LoxoneAPI(
    `${loxConn.host}:${loxConn.port || 80}`,
    loxConn.user,
    loxConn.pass,
    true,        // auto-reconnect
    'Token-Enc', // RSA+AES-verschlüsselte Token-Auth (Firmware 9.x+)
    30000
  );

  // node-lox-ws-api ruft in reconnect() setTimeout(..., this._reconnect_time)
  // auf, initialisiert _reconnect_time aber nirgends → undefined → 0 ms. Bei
  // nicht erreichbarem Miniserver (Boot, Netz weg) entsteht dadurch eine
  // Reconnect-Schleife ohne Pause (im Log: hunderte "Verbindung getrennt /
  // Reconnect…" in Folge). Daher hier explizit setzen.
  loxApi._reconnect_time = 5000;

  // Merkt, ob die Loxone-WS-Verbindung aktuell authentifiziert ist — Befehle,
  // die davor ankommen (z.B. Panel published direkt nach eigenem Boot,
  // während die Bridge noch verbindet), würden sonst stillschweigend verloren
  // gehen, ohne dass das im Log auftaucht.
  let loxAuthorized = false;
  let structureWatchdog = null;
  loxApi.on('authorized',      () => {
    loxAuthorized = true;
    console.log('[lox] Authentifiziert ✓');
    publishBridgeHeartbeat(); // sofort, nicht erst bis zu 60s auf den Timer warten
    // Die Lib holt LoxAPP3.json nach jeder Authentifizierung selbst und meldet
    // sie per 'get_structure_file'. Bleibt das aus, wären wir verbunden, aber
    // ohne Filter — alle Sensor-/Zustandsupdates würden dann still verworfen
    // (publishState()'s stateFilter-Check), ohne dass sich das von selbst
    // erholt (2026-11-19 im Code gefunden: vorher nur ein Log-Eintrag, keine
    // Reaktion — genau das erklärt "Panel bekommt keine Daten mehr" nach
    // einem Miniserver-Neustart, der WS-Reconnect der Lib ist selbst
    // robust, aber dieser Sonderfall "verbunden, aber ohne Struktur" wurde
    // bisher nicht behandelt). loxApi.close() loest sauber den Lib-eigenen
    // Reconnect-Zyklus aus (Connection.close() -> 'close'-Event ->
    // reconnect(), siehe node-lox-ws-api/lib/API.js) - kein Prozess-Neustart
    // noetig.
    clearTimeout(structureWatchdog);
    structureWatchdog = setTimeout(() => {
      if (loxAuthorized && !structureLive) {
        console.error('[lox] Authentifiziert, aber keine Struktur (LoxAPP3.json) erhalten — erzwinge Reconnect');
        loxApi.close();
      }
    }, 30000);
  });
  // Live-Struktur vom Miniserver: ersetzt Start-/Cache-Zustand und baut
  // stateFilter + Seriennummer neu auf (läuft synchron VOR enablebinstatusupdate,
  // die initialen Werte landen also schon im neuen Filter).
  loxApi.on('get_structure_file', (structure) => {
    console.log('[lox] Struktur (LoxAPP3.json) per WebSocket erhalten');
    cacheStructure(structure);
    applyStructure(structure, 'WebSocket', true);
  });
  loxApi.on('auth_failed',     () => { loxAuthorized = false; console.error('[lox] Authentifizierung fehlgeschlagen'); });
  loxApi.on('connect_failed',  () => { loxAuthorized = false; console.error('[lox] Verbindung fehlgeschlagen'); });
  loxApi.on('connection_error',(e) => console.error('[lox] Fehler:', e && e.message || e));
  loxApi.on('close',           () => { loxAuthorized = false; structureLive = false; console.warn('[lox] Verbindung getrennt'); });
  loxApi.on('reconnect',       () => console.log('[lox] Reconnect…'));

  // ── Latenz-Messung: MQTT-Befehl empfangen → Loxone meldet neue State ──
  // uuid → Zeitpunkt (ms) des letzten gesendeten Befehls für diese UUID.
  // Wird beim Senden gesetzt, beim passenden Rückmelde-Event ausgelesen und
  // gelöscht. Loxone sendet State-Updates für ALLE Controls (nicht nur die
  // im stateFilter erlaubten), daher funktioniert das auch für Ziele wie
  // Sensor-Ziele, die die Bridge sonst nicht nach MQTT weiterleitet.
  const pendingCommands = new Map();

  function handleLoxUpdate(uuid, value) {
    const key = uuid.toLowerCase();
    const sentAt = pendingCommands.get(key);
    if (sentAt !== undefined) {
      pendingCommands.delete(key);
      if (logLevel.enabled(logLevel.DEBUG)) console.log(`[latenz] ${key}: ${Date.now() - sentAt}ms (MQTT-Befehl → Loxone-Rückmeldung)`);
    }
    publishState(uuid, value);
    customTopics.onLoxUpdate(uuid, value);
  }

  loxApi.on('update_event_value', (uuid, value) => handleLoxUpdate(uuid, value));
  loxApi.on('update_event_text',  (uuid, text)  => handleLoxUpdate(uuid, text));

  // Manche Topic_*-Felder in der Firmware haben nie eine echte UUID bekommen
  // und stehen noch auf dem Platzhalter-Default aus globals.yaml (z.B.
  // "Topic_Mic", falls "Mikrofon / Geräusch" im Panel nicht konfiguriert
  // wurde). Solche Werte werden trotzdem published — ohne diese Prüfung
  // würde die Bridge sinnlos "jdev/sps/io/topic_mic/…" an Loxone schicken.
  const LOX_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{16}$/i;

  // Sicherheitsreview 2026-11-27 (Punkt 3): value landet unverändert hinter
  // der UUID im Kommando "jdev/sps/io/<uuid>/<value>" - ein "/" darin würde
  // zusätzliche Pfadsegmente einschleusen. Echte Werte (Zahlen, on/off,
  // Up/Down-Pulse etc.) enthalten nie "/" oder Leerraum.
  //
  // Nachgebessert (2026-12-03, auf Hardware gefunden): die Regel war zu
  // pauschal - LightControllerV2s EIGENES, legitimes Kommandoformat für
  // Szenen ("changeTo/<sceneNr>", siehe MiraiPanel-LCD modules/light_template.yaml
  // + lvgl_ui.yaml) braucht genau diesen einen Schrägstrich und wurde
  // dadurch komplett blockiert (Licht An/Aus UND Szenenauswahl, beides
  // nutzt changeTo/<n>) - lautlos verworfen, nur im Bridge-Log sichtbar.
  // Jetzt explizit genau ein "Wort/Zahl"-Segment zusätzlich erlaubt, statt
  // generell jeden Schrägstrich durchzulassen - ein injizierter zweiter
  // UUID-Pfad (".../changeTo/<uuid>/...") besteht weiterhin nicht aus
  // reinen Ziffern und bleibt blockiert.
  const CMD_VALUE_RE = /^[^/\s]+(\/[0-9]+)?$/;

  // node-lox-ws-api's send_command() hat keinerlei Fehlerbehandlung/Rückgabe
  // (kein Callback, kein Promise, keine Prüfung ob die Verbindung überhaupt
  // steht) — ein interner Fehler (z.B. Verbindung/Auth noch nicht bereit)
  // geht sonst komplett lautlos unter. Deshalb hier explizit absichern.
  //
  // NICHT über is_connected() prüfen (Bug, 2026-09-22 auf Hardware
  // reproduziert — Log zeigte wiederholt "send_command fehlgeschlagen ...
  // Cannot read properties of undefined (reading 'prepare_secure_command')"
  // während eines Reconnects nach Miniserver-Reboot): is_connected() prüft
  // in node-lox-ws-api nur `this.connection !== undefined` (Transport-Ebene)
  // — die Property wird synchron gesetzt, sobald die WebSocket-Verbindung
  // steht (API.connect() → register_connection()), aber der Auth-Handshake
  // (this._auth, benötigt von send_command() für prepare_secure_command())
  // läuft danach noch asynchron über mehrere Round-Trips und wird erst bei
  // erfolgreicher Auth neu erzeugt (siehe register_auth_object() in
  // node-lox-ws-api/lib/API.js). Es gibt also nach jedem (Re-)Connect ein
  // reales Zeitfenster, in dem is_connected()==true, aber this._auth noch
  // undefined ist — genau das Fenster, das den Crash auslöste. loxAuthorized
  // (unser eigenes, exakt auf das 'authorized'-Event getaktetes Flag) ist
  // der korrekte Gate, nicht is_connected().
  function sendToLoxone(uuid, value) {
    const key = uuid.toLowerCase();
    if (!LOX_UUID_RE.test(key)) {
      console.warn(`[cmd] Ziel sieht nicht wie eine echte Loxone-UUID aus, übersprungen: "${key}" = ${value} — vermutlich unkonfiguriertes Topic_*-Feld im Panel (siehe Einstellungen/Sensor-Ziele)`);
      return;
    }
    if (!loxAuthorized) {
      console.warn(`[cmd] Noch nicht bei Loxone authentifiziert — Befehl verworfen: ${key} = ${value}`);
      return;
    }
    if (!CMD_VALUE_RE.test(value)) {
      console.warn(`[cmd] Payload enthält ungültige Zeichen, verworfen: ${key} = ${JSON.stringify(value)}`);
      return;
    }
    if (logLevel.enabled(logLevel.DEBUG)) console.log(`[cmd] jdev/sps/io/${key}/${value}`);
    try {
      pendingCommands.set(key, Date.now());
      loxApi.send_command(`jdev/sps/io/${key}/${value}`);
    } catch (e) {
      pendingCommands.delete(key);
      console.error(`[cmd] send_command fehlgeschlagen für ${key}:`, e && e.message || e);
    }
  }

  console.log(`[lox] Verbinde mit ${loxConn.host}:${loxConn.port || 80}…`);
  loxApi.connect();
}

// ── Zonen-Scan für die Config-UI ────────────────────────────────────────
// Nur 127.0.0.1, NIE von außen erreichbar — api.php (läuft auf demselben
// Host) fragt das per file_get_contents() ab, wenn im Web-UI auf "Zonen
// suchen" geklickt wird (siehe Panel-Editor, Audioserver-Host/Zone). Erspart
// das manuelle "Probe-Skript laufen lassen und JSON lesen"-Prozedere von
// vorher — nutzt exakt dieselbe AudioserverClient-Verbindung/-Logik wie der
// normale Zonen-Betrieb (siehe setupAudioZones), nur einmalig und mit
// Timeout statt dauerhaft.
//
// Bekannte Einschränkung: für jeden je abgefragten (auch falschen/getippten)
// Host bleibt über getAudioserverClient() eine dauerhafte WS-Verbindung
// bestehen (inkl. eigenem Reconnect-Loop, siehe audioserver.js) — bei
// gelegentlicher manueller Nutzung im Web-UI vernachlässigbar, kein Cleanup
// vorgesehen.
const ZONE_SCAN_PORT = 17091;

// Sicherheitsreview 2026-12-03 (M1, KRITISCH): dieser Server lauscht zwar nur
// auf 127.0.0.1 - erreichbar war er trotzdem von JEDEM im LAN, per SSRF über
// das unauthentifizierte cover_proxy.php (html/, kein Login). Ein Angreifer
// konnte so /setup-loxone-radio mit einer selbstgewählten Ziel-IP aufrufen
// lassen und über die anschließende Authentifizierung
// (getAudioserverControlClient -> audioserver_auth.js _authenticate()) ein
// Miniserver-Admin-JWT exfiltrieren (siehe cover_proxy.php-Kommentar für die
// volle Kette). Jetzt zusätzlich ein Zufallstoken, das NUR api.php (derselbe
// Host, liest dieselbe Datei) kennt - der cover_proxy.php-SSRF-Weg bleibt
// damit tot, selbst falls dessen eigener Filter je eine Lücke hätte.
const SCAN_TOKEN_FILE = path.join(PATHS.data, 'scan.token');
let scanToken = null;
function ensureScanToken() {
  try {
    scanToken = crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(SCAN_TOKEN_FILE, scanToken, { mode: 0o600 });
  } catch (e) {
    console.error('[scan] Token konnte nicht geschrieben werden:', e.message);
  }
}

function startZoneScanServer(port) {
  ensureScanToken();
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, `http://127.0.0.1:${port}`);

    if (!scanToken || req.headers['x-mirai-scan-token'] !== scanToken) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'forbidden' }));
      return;
    }

    if (url.pathname === '/scan-zones') {
      const host = url.searchParams.get('host');
      const wsPort = parseInt(url.searchParams.get('port'), 10) || 7091;
      if (!host) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'host fehlt' }));
        return;
      }
      // Zweite Absicherung neben dem Token (M1): Ziel muss eine eigene
      // LAN-Adresse sein - derselbe Zweck wie bei isAllowedPanelHost() unten
      // (Audioserver/Sonn Core laufen immer im eigenen Heimnetz, nie extern).
      if (!isAllowedPanelHost(host)) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'invalid host' }));
        return;
      }

      console.log(`[scan] Zonen-Suche gestartet: ${host}:${wsPort}`);
      const client = getAudioserverClient(host, wsPort);

      // Aus dem Zonen-Cache lesen (getKnownZones()), nicht auf frische 'zone'-
      // Events warten: bei einer schon länger laufenden Verbindung (z.B. weil
      // eine konfigurierte Zone dieselbe Verbindung schon nutzt) kommen sonst
      // nur für gerade AKTIV spielende Zonen neue Events — ruhige/pausierte
      // Zonen wären unsichtbar, obwohl der Cache sie längst kennt (auf
      // Hardware beobachtet 2026-09-10: nur 1 von 4 Zonen gefunden). Trotzdem
      // kurz warten, falls die Verbindung gerade erst neu aufgebaut wird und
      // den initialen Dump noch nicht empfangen hat.
      setTimeout(() => {
        const result = client.getKnownZones().sort((a, b) => a.playerid - b.playerid);
        console.log(`[scan] ${result.length} Zone(n) gefunden für ${host}:${wsPort}`);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      }, 3000);
      return;
    }

    // ── Loxone-Radio-Sender (Streampal) per Knopfdruck in Sonn Core einrichten ─
    // Zentrale, einmalige/wiederholbare Registrierung (siehe
    // loxone_radio_setup.js) — z.B. nach einer Sonn-Core-Neuinstallation
    // erneut auslösbar, ohne Dubletten (Idempotenz-Check dort). msno kommt
    // NICHT aus dem Web-UI (panel.audioserver_msno ist dort bisher nicht
    // editierbar) — immer cfg.loxone.msno, exakt wie in setupAudioZones()
    // oben. Sicherheitsreview 2026-12-03 (M1): ein "?msno="-Query-Override
    // gab es hier vorher zusätzlich - kein legitimer Aufrufer nutzte ihn
    // (api.php übergibt beim Aufruf dieses Endpunkts nie msno in der URL,
    // siehe dort), er war reine zusätzliche Angriffsfläche über denselben
    // SSRF-Weg (freie Miniserver-Auswahl bei mehreren konfigurierten
    // Minisys). Jetzt entfernt.
    if (url.pathname === '/setup-loxone-radio') {
      const host = url.searchParams.get('host');
      const wsPort = parseInt(url.searchParams.get('port'), 10) || 7091;
      const msno = cfg.loxone && cfg.loxone.msno;
      if (!host) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'host fehlt' }));
        return;
      }
      if (!isAllowedPanelHost(host)) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'invalid host' }));
        return;
      }
      if (!msno) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Kein Miniserver konfiguriert (cfg.loxone.msno)' }));
        return;
      }

      console.log(`[loxone-radio-setup] Gestartet: ${host}:${wsPort} (Miniserver #${msno})`);
      let msConn;
      try {
        msConn = loadMiniserverConn(msno);
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: `Miniserver #${msno} nicht ladbar: ${e.message}` }));
        return;
      }
      setupLoxoneRadioStreams(host, wsPort, msConn)
        .then((result) => {
          console.log(`[loxone-radio-setup] Fertig: ${result.added.length} neu, ${result.skipped.length} vorhanden, ${result.errors.length} Fehler`);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(result));
        })
        .catch((e) => {
          console.error('[loxone-radio-setup] Fehlgeschlagen:', e.message);
          res.writeHead(502, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: e.message }));
        });
      return;
    }

    res.writeHead(404);
    res.end();
  });
  server.on('error', (e) => console.error('[scan] Server-Fehler:', e.message));
  server.listen(port, '127.0.0.1', () => console.log(`[scan] Zonen-Scan-Server auf 127.0.0.1:${port}`));
}

startZoneScanServer(ZONE_SCAN_PORT);

// ── WSS-Proxy fuers Babyphone (MiraiFon-App) ──────────────────────────────
// Das Panel spricht nur Klartext-ws:// (siehe MiraiPanel-LCD,
// custom-components/babyfon_stream.h) — das reicht fuers Audio im LAN, aber
// sobald die App selbst ueber HTTPS laeuft (noetig fuer Benachrichtigungen/
// Kamera-QR-Scan), wuerde der Browser eine Klartext-ws://-Verbindung als
// Mixed Content blockieren. Dieser Proxy terminiert TLS auf dem LoxBerry
// (selbstsigniertes Zertifikat, Browser fragt beim ersten Mal einmalig nach
// Vertrauen) und reicht alles unveraendert als Klartext-ws:// ans Panel
// weiter — am Panel selbst aendert sich dafuer nichts. 2026-10-01.
const WSS_PROXY_PORT = 8443;
const WSS_CERT_DIR = path.join(PATHS.data, 'ssl');

function ensureProxyCert() {
  const certFile = path.join(WSS_CERT_DIR, 'wss-proxy.crt');
  const keyFile  = path.join(WSS_CERT_DIR, 'wss-proxy.key');
  if (fs.existsSync(certFile) && fs.existsSync(keyFile)) {
    return { cert: fs.readFileSync(certFile), key: fs.readFileSync(keyFile) };
  }
  fs.mkdirSync(WSS_CERT_DIR, { recursive: true });
  console.log('[wss-proxy] Erzeuge einmaliges selbstsigniertes Zertifikat...');
  // -days 3650 (10 Jahre): bewusst lang, da das Zertifikat sowieso nie von
  // einer oeffentlichen CA signiert/validiert wird — der Browser muss ihm
  // ohnehin einmalig manuell vertrauen, ein kurzes Ablaufdatum brächte hier
  // keinen Sicherheitsgewinn, nur wiederkehrenden Aerger.
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', keyFile, '-out', certFile,
    '-days', '3650', '-subj', '/CN=miraifon-proxy',
  ]);
  return { cert: fs.readFileSync(certFile), key: fs.readFileSync(keyFile) };
}

// Nur private LAN-Adressen (RFC1918) oder .local-Hostnamen als Panel-Ziel
// erlaubt - verhindert, dass der Config-Proxy unten als offenes Relay ins
// oeffentliche Internet missbraucht werden kann (SSRF). Der ganze Zweck
// dieses Endpunkts ist ausschliesslich die Kommunikation mit dem eigenen
// Panel im selben Heimnetz, nie mit irgendeinem fremden Host.
const PRIVATE_LAN_HOST_RE = /^(10\.\d{1,3}\.\d{1,3}\.\d{1,3}|127\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})$/;
function isAllowedPanelHost(host) {
  if (host.endsWith('.local')) return true;
  // Sicherheitsreview 2026-11-27 (Punkt 2): die Regex hatte bisher keinen
  // Endanker UND wurde direkt auf den rohen Hostnamen angewendet - ein
  // Hostname wie "192.168.evil.com" erfuellte "^192\.168\." und waere
  // durchgerutscht. net.isIP() akzeptiert nur echte IP-Literale, danach
  // greift die Regex ausschliesslich auf dieser IP, kein DNS-Trick mehr
  // moeglich.
  if (net.isIP(host) !== 4) return false;
  return PRIVATE_LAN_HOST_RE.test(host);
}

// HTTPS→HTTP-Durchreiche fuer GENAU EINEN Zweck: die MiraiFon-App soll die
// Empfindlichkeit der Lautstaerke-Warnung auch ueber HTTPS (Browser/iPhone,
// wo ein direkter Klartext-fetch() am selben Mixed-Content-Problem
// scheitern wuerde wie vorher die WebSocket-Verbindung) einstellen koennen,
// ohne dass das Panel selbst HTTPS braeuchte. BEWUSST kein generischer
// Proxy (das waere eine Sicherheitsluecke): Zielpfad am Panel ist fest
// verdrahtet (/api/babyfon/config), niemals vom Client bestimmbar, nur
// Methode (GET/POST) und panel/port (wie beim bestehenden WS-Audio-Proxy)
// kommen von aussen - zusaetzlich gegen SSRF abgesichert durch
// isAllowedPanelHost() oben und ein winziges Body-Limit (das Settings-JSON
// hat genau ein Feld).
function handleBabyfonConfigProxy(req, res) {
  const url = new URL(req.url, 'https://127.0.0.1');
  if (url.pathname !== '/babyfon-config' || (req.method !== 'GET' && req.method !== 'POST')) {
    res.writeHead(404);
    res.end();
    return;
  }
  const panelHost = url.searchParams.get('panel');
  const panelPort = parseInt(url.searchParams.get('port'), 10) || 5000;
  if (!panelHost || !isAllowedPanelHost(panelHost)) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end('{"error":"invalid panel host"}');
    return;
  }
  const authToken = req.headers['x-auth-token'] || '';

  const chunks = [];
  let size = 0;
  req.on('data', (chunk) => {
    size += chunk.length;
    if (size > 512) { req.destroy(); return; } // das Settings-JSON hat genau ein Feld
    chunks.push(chunk);
  });
  req.on('end', () => {
    const bodyBuf = Buffer.concat(chunks);
    const proxyReq = http.request({
      host: panelHost,
      port: panelPort,
      path: '/api/babyfon/config',
      method: req.method,
      timeout: 5000,
      headers: {
        'X-Auth-Token': authToken,
        'Content-Type': 'application/json',
        'Content-Length': bodyBuf.length,
      },
    }, (proxyRes) => {
      res.writeHead(proxyRes.statusCode, { 'Content-Type': 'application/json' });
      proxyRes.pipe(res);
    });
    proxyReq.on('error', (e) => {
      console.warn('[wss-proxy] Config-Proxy: Panel nicht erreichbar:', e.message);
      if (!res.headersSent) { res.writeHead(502, { 'Content-Type': 'application/json' }); }
      res.end('{"error":"panel unreachable"}');
    });
    proxyReq.on('timeout', () => proxyReq.destroy());
    if (req.method === 'POST') proxyReq.write(bodyBuf);
    proxyReq.end();
  });
}

function startBabyfonWssProxy(port) {
  let certPair;
  try {
    certPair = ensureProxyCert();
  } catch (e) {
    console.error('[wss-proxy] Konnte Zertifikat nicht erzeugen/laden (ist openssl installiert?):', e.message);
    return;
  }

  const httpsServer = https.createServer(certPair, (req, res) => {
    handleBabyfonConfigProxy(req, res);
  });
  const wss = new WebSocket.Server({ server: httpsServer, path: '/babyfon' });

  wss.on('connection', (appWs, req) => {
    const url = new URL(req.url, `https://127.0.0.1:${port}`);
    const panelHost = url.searchParams.get('panel');
    const panelPort = parseInt(url.searchParams.get('port'), 10) || 5000;
    const token = url.searchParams.get('token') || '';

    // Sicherheitsreview 2026-11-27 (Punkt 2): diese Prüfung lief bisher NUR
    // im HTTP-Config-Pfad (handleBabyfonConfigProxy) - der WS-Pfad hier
    // (öffentlich auf 0.0.0.0 erreichbar) hat panelHost nur auf Existenz,
    // nie auf Zulässigkeit geprüft. Damit ließ sich dieser Proxy als
    // SSRF-Relais gegen beliebige Hosts im Internet missbrauchen.
    if (!panelHost || !isAllowedPanelHost(panelHost)) {
      console.warn(`[wss-proxy] Verbindung mit fehlendem/unzulässigem ?panel= abgelehnt: ${panelHost}`);
      appWs.close(1008, 'panel fehlt oder unzulässig');
      return;
    }

    const panelUrl = `ws://${panelHost}:${panelPort}/api/babyfon/stream?token=${encodeURIComponent(token)}`;
    console.log(`[wss-proxy] App verbunden, leite weiter an ${panelHost}:${panelPort}`);
    const panelWs = new WebSocket(panelUrl);

    // Reine bidirektionale Weiterleitung, roh - der Proxy muss nicht
    // verstehen, was durchfliesst (binaeres PCM-Audio, JSON-Alarm als Text),
    // nur TLS auf der App-Seite terminieren. Kurze Warteschlange, falls die
    // App (bisher ungenutzt, aber zur Vollstaendigkeit) etwas sendet, bevor
    // die Panel-Verbindung selbst steht.
    let panelReady = false;
    const pending = [];
    panelWs.on('open', () => {
      panelReady = true;
      for (const msg of pending) panelWs.send(msg);
      pending.length = 0;
    });
    panelWs.on('message', (data, isBinary) => {
      if (appWs.readyState === WebSocket.OPEN) appWs.send(data, { binary: isBinary });
    });
    panelWs.on('close', () => appWs.close());
    panelWs.on('error', (e) => {
      console.warn('[wss-proxy] Panel-Verbindung fehlgeschlagen:', e.message);
      appWs.close(1011, 'Panel nicht erreichbar');
    });

    appWs.on('message', (data) => {
      if (panelReady && panelWs.readyState === WebSocket.OPEN) panelWs.send(data);
      else pending.push(data);
    });
    appWs.on('close', () => {
      if (panelWs.readyState === WebSocket.OPEN || panelWs.readyState === WebSocket.CONNECTING) panelWs.close();
    });
    appWs.on('error', () => panelWs.close());
  });

  httpsServer.on('error', (e) => console.error('[wss-proxy] Server-Fehler:', e.message));
  httpsServer.listen(port, '0.0.0.0', () => {
    console.log(`[wss-proxy] Babyfon-WSS-Proxy auf Port ${port} (wss://<loxberry-ip>:${port}/babyfon?panel=<panel-ip>&token=<token>)`);
  });
}

startBabyfonWssProxy(WSS_PROXY_PORT);

main().catch(e => {
  console.error('[bridge] Fataler Fehler:', e);
  process.exit(1);
});
