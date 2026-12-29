'use strict';
// Freie Weiterleitungen MQTT-Topic <-> Loxone-UUID (cfg.custom_topics).
// Ersetzt das Plugin lox2mqtt für Geräte mit fest einkompilierten Topics.
//   direction "to_mqtt": Loxone-Zustand  → MQTT-Topic (retained)
//   direction "to_lox":  MQTT-Topic      → Loxone-Eingang
// Nur exakt eingetragene Topic/UUID-Paare werden bedient, keine Platzhalter.

const UUID_RE   = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{16}$/;
const NUMBER_RE = /^-?\d+(\.\d+)?$/;
const MAX_TEXT  = 128;

function normalize(list, warn) {
  const out = [];
  const seen = new Map(); // topic → direction
  for (const raw of Array.isArray(list) ? list : []) {
    const e = {
      name:      String((raw && raw.name) || ''),
      direction: String((raw && raw.direction) || ''),
      topic:     String((raw && raw.topic) || '').trim(),
      uuid:      String((raw && raw.uuid) || '').trim().toLowerCase(),
      type:      raw && raw.type === 'text' ? 'text' : 'number',
    };
    const label = e.name || e.topic || '(leer)';
    let problem = null;
    if (e.direction !== 'to_mqtt' && e.direction !== 'to_lox') problem = 'Richtung ungültig';
    else if (!e.topic || /[+#\s\0]/.test(e.topic)) problem = 'Topic leer oder mit Platzhalter/Leerzeichen';
    else if (e.topic.startsWith('mirai/')) problem = 'Topics unter mirai/ sind für die Bridge reserviert';
    else if (!UUID_RE.test(e.uuid)) problem = 'UUID ungültig';
    else if (seen.has(e.topic)) problem = 'Topic doppelt eingetragen';
    if (problem) { warn(`[custom] Eintrag "${label}" übersprungen: ${problem}`); continue; }
    seen.set(e.topic, e.direction);
    out.push(e);
  }
  return out;
}

// sendToLoxone(uuid, value) kommt aus bridge.js (prüft Anmeldung und Format).
// Rückgabe: { onLoxUpdate(uuid, value) }, von handleLoxUpdate() aufzurufen.
function setupCustomTopics(cfg, mqttClient, sendToLoxone) {
  const entries = normalize(cfg.custom_topics, console.warn);
  const byUuid  = new Map(); // uuid → [Eintrag, …]   (to_mqtt)
  const byTopic = new Map(); // topic → Eintrag        (to_lox)
  const last    = new Map(); // topic → letzter Wert   (to_mqtt)

  for (const e of entries) {
    if (e.direction === 'to_lox') byTopic.set(e.topic, e);
    else byUuid.set(e.uuid, [...(byUuid.get(e.uuid) || []), e]);
  }
  if (entries.length) {
    console.log(`[custom] ${entries.length - byTopic.size} Weiterleitungen Loxone → MQTT, ${byTopic.size} MQTT → Loxone`);
  }

  mqttClient.on('connect', () => {
    if (byTopic.size) {
      mqttClient.subscribe([...byTopic.keys()], { qos: 0 }, (err) => {
        if (err) console.error('[custom] Abo fehlgeschlagen:', err.message);
        else console.log(`[custom] ${byTopic.size} Topics abonniert`);
      });
    }
    // Werte nachreichen, die Loxone vor der Broker-Verbindung gemeldet hat.
    for (const [topic, value] of last) mqttClient.publish(topic, value, { qos: 0, retain: true });
  });

  mqttClient.on('message', (topic, message, packet) => {
    const e = byTopic.get(topic);
    if (!e) return;
    // Gespeicherte Altwerte nicht als neue Meldung (z.B. Bewegung) werten.
    if (packet && packet.retain) return;
    const value = message.toString().trim();
    if (e.type === 'text') {
      if (!value || value.length > MAX_TEXT || /[\x00-\x1f\x7f]/.test(value)) {
        console.warn(`[custom] Text verworfen (${e.name || topic})`);
        return;
      }
      // Kodiert: Leerzeichen und "/" können den Loxone-Befehl nicht verändern.
      sendToLoxone(e.uuid, encodeURIComponent(value));
    } else if (NUMBER_RE.test(value)) {
      sendToLoxone(e.uuid, value);
    } else {
      console.warn(`[custom] Kein Zahlenwert, verworfen (${e.name || topic}): ${JSON.stringify(value.slice(0, 40))}`);
    }
  });

  return {
    onLoxUpdate(uuid, value) {
      const targets = byUuid.get(String(uuid).toLowerCase());
      if (!targets) return;
      for (const e of targets) {
        last.set(e.topic, String(value));
        if (mqttClient.connected) mqttClient.publish(e.topic, String(value), { qos: 0, retain: true });
      }
    },
  };
}

module.exports = { setupCustomTopics, normalize };
