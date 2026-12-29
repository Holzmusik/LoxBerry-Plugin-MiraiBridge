<?php
// MiraiBridge – Wallbox-Fahrzeugfoto
// Liegt in html/ (kein Login) — vom Panel direkt abgerufen, wie cover_proxy.php.
// ?slot=1|2|3
require_once "loxberry_system.php"; // liefert $lbpdatadir (kein Auth-Gate, nur Pfade)

$slot = isset($_GET['slot']) ? (int)$_GET['slot'] : 0;
if ($slot < 1 || $slot > 3) {
    http_response_code(400);
    exit;
}

// bin/bridge.js (setupWallbox()/persistWallboxState()) pflegt diese kleine
// Cache-Datei bei jeder Fahrzeug-Zuordnungsänderung bzw. Foto-URL-Änderung —
// PHP kann selbst kein MQTT lesen, das ist der einzige Weg, wie dieses
// Skript erfährt, welches Fahrzeug (falls überhaupt) gerade diesem Slot per
// Zeit-Korrelation zugeordnet ist.
$state_file = $lbpdatadir . '/wallbox_state.json';
$state = @json_decode(@file_get_contents($state_file), true) ?: [];
$entry = $state[(string)$slot] ?? null;
$image_url = (is_array($entry) && !empty($entry['imageUrl']) && is_string($entry['imageUrl'])) ? $entry['imageUrl'] : null;

$fallback_file = $lbpdatadir . "/wallbox-fallback-$slot.jpg";

if ($image_url !== null) {
    // Fahrzeug zugeordnet: Foto über den bereits gehärteten cover_proxy.php
    // beziehen (is_public_http_url()-Validierung, Redirect-Kontrolle,
    // Dekompressionsbomben-Schutz, GD-Re-Encode, Output-Cache — alles schon
    // vorhanden, hier NICHT duplizieren). Interner Loopback-Call statt
    // HTTP-Redirect an den ESP, weil dessen HTTP-Client-Redirect-Verhalten
    // (esp_http_client) hier nicht verlässlich bekannt ist — ein 302 könnte
    // auf dem Panel stillschweigend scheitern, ein interner Fetch nicht.
    $proxy_url = 'http://127.0.0.1/plugins/miraibridge/cover_proxy.php?url='
        . urlencode($image_url) . '&w=420&h=420';
    $ctx = stream_context_create(['http' => ['timeout' => 8, 'ignore_errors' => true]]);
    $data = @file_get_contents($proxy_url, false, $ctx);
    $status_line = $http_response_header[0] ?? '';
    preg_match('#^HTTP/\S+\s+(\d+)#', $status_line, $sm);
    $code = isset($sm[1]) ? (int)$sm[1] : 0;
    if ($data !== false && $code === 200) {
        header('Content-Type: image/jpeg');
        header('Content-Length: ' . strlen($data));
        header('Cache-Control: public, max-age=3600');
        echo $data;
        exit;
    }
    // Fetch über cover_proxy.php fehlgeschlagen (Polestar-CDN down, Foto-URL
    // abgelaufen o.ä.) — auf das Fallback-Bild unten durchfallen statt 502.
}

if (is_file($fallback_file) && filesize($fallback_file) > 0) {
    header('Content-Type: image/jpeg');
    header('Content-Length: ' . filesize($fallback_file));
    header('Cache-Control: public, max-age=3600');
    readfile($fallback_file);
    exit;
}

// Kein Fahrzeug zugeordnet UND kein Fallback-Bild hochgeladen — 404 ist
// unkritisch, die Firmware zeigt dafür bereits ihren eigenen "Kein Foto"-
// Platzhalter (siehe lbl_wallbox_no_photo in modules/lvgl_ui.yaml).
http_response_code(404);
