'use strict';

// ── Service-Ordner eines ECHTEN Loxone-Audioservers abfragen ──────────────
// Diagnose-Skript, KEIN Teil des laufenden bridge.js. Entstanden 2026-12-04
// bei der Suche nach "Best of Xmas" (Saison-Sender aus der Loxone-App, der
// unter den offenen Streampal-Mount-Namen nicht auftauchte). Ergebnis:
// "audio/cfg/getservicefolder/loxoneradio/0/50" (NICHT .../0/0/50 oder ohne
// Argumente) liefert die komplette Senderliste inkl. Saison-Sendern, auf
// einem ECHTEN Audioserver authentifiziert per secure/authenticate (siehe
// audioserver_auth.js) - Sonn Core hat diesen Service-Ordner nicht (dafür
// gibt es die offenen Streampal-URLs, siehe loxone_radio_setup.js). Jeder
// Eintrag liefert u.a. "streamurl" als .../auth/play.cgi?stream=<mount> -
// das ist die unzuverlässige Redirect-Form; die direkte Mount-URL
// (.../streams/mounts/<mount>) aus loxone_radio_setup.js funktioniert auch
// hier und ist vorzuziehen (siehe dortiger Kommentar zu play.cgi).
//
// WICHTIG: muss auf der LoxBerry laufen (Zugriff auf den echten Audioserver
// im LAN) - von hier aus (Claude) ist das Netzwerk nicht erreichbar.
//
// Miniserver-Zugangsdaten werden direkt als Argumente übergeben (nicht per
// loadMiniserverConn(msno)/general.json-Lookup) - praktisch, wenn der
// zugehörige Miniserver NICHT auf dieser LoxBerry registriert ist (z.B.
// ein fremdes/externes System, das nur im selben LAN erreichbar ist).
//
// Nutzung:
//   node probe_loxoneradio_servicefolder.js <audioserver-host> <audioserver-port> \
//        <miniserver-host> <miniserver-user> <miniserver-pass> [miniserver-port=80] [https=0/1]

const { AudioserverControlClient } = require('../bin/audioserver_auth');

function waitFor(ws, matcher, timeoutMs) {
  timeoutMs = timeoutMs || 5000;
  return new Promise(function (resolve, reject) {
    var t = setTimeout(function () {
      ws.removeListener('message', onMsg);
      reject(new Error('Timeout'));
    }, timeoutMs);
    function onMsg(data) {
      var parsed;
      try { parsed = JSON.parse(data.toString()); } catch (e) { return; }
      if (matcher(parsed)) {
        clearTimeout(t);
        ws.removeListener('message', onMsg);
        resolve(parsed);
      }
    }
    ws.on('message', onMsg);
  });
}

async function tryCmd(ws, cmd) {
  console.log('\n>>> ' + cmd);
  try {
    var wait = waitFor(ws, function (m) { return JSON.stringify(m).length > 0; }, 5000);
    ws.send(cmd);
    var res = await wait;
    console.log('<<<', JSON.stringify(res).slice(0, 4000));
    return res;
  } catch (e) {
    console.log('<<< (keine Antwort / Timeout):', e.message);
    return null;
  }
}

async function main() {
  var args = process.argv.slice(2);
  var host = args[0], portArg = args[1], msHost = args[2], msUser = args[3], msPass = args[4], msPortArg = args[5], msSecureArg = args[6];
  if (!host || !msHost || !msUser || !msPass) {
    console.error('Nutzung: node probe_loxoneradio_servicefolder.js <audioserver-host> <audioserver-port> <miniserver-host> <miniserver-user> <miniserver-pass> [miniserver-port=80] [https=0/1]');
    process.exit(1);
  }
  var port = portArg ? parseInt(portArg, 10) : 7091;
  var msConn = {
    host: msHost,
    port: msPortArg ? parseInt(msPortArg, 10) : 80,
    secure: msSecureArg === '1',
    user: msUser,
    pass: msPass,
  };
  console.log('[probe] Miniserver fuer JWT: ' + msConn.host + ':' + msConn.port + (msConn.secure ? ' (HTTPS)' : '') + ' als "' + msConn.user + '"');

  var client = new AudioserverControlClient(host, port, msConn);
  var authenticated = await client.ready();
  if (!authenticated) {
    console.error('FEHLER: Nicht authentifiziert (' + client.authFailReason + ') - ohne das geht getservicefolder vermutlich nicht.');
    process.exit(1);
  }
  console.log('OK: Authentifiziert.\n');

  var ws = client.ws;

  // audio/cfg/getservicefolder/loxoneradio/0/50 ist die verifizierte Form
  // (Ordner-ID 0, Start 0, Count 50) - die anderen bleiben als Dokumentation
  // stehen, welche Varianten NICHT funktionieren (error "no loxoneradio"
  // bzw. derselbe Treffer mehrfach).
  var candidates = [
    'audio/cfg/getservicefolder/loxoneradio/0/50',
    'audio/cfg/getservicefolder/loxoneradio/0/0/50',
    'audio/cfg/getservicefolder/loxoneradio',
    'audio/cfg/getradios',
  ];

  for (var i = 0; i < candidates.length; i++) {
    await tryCmd(ws, candidates[i]);
    await new Promise(function (r) { setTimeout(r, 300); });
  }

  client.close();
  process.exit(0);
}

main().catch(function (e) {
  console.error('[probe] Fehler:', e);
  process.exit(1);
});
