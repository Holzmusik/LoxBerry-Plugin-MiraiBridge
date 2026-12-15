<?php
// MiraiBridge – Cover-Bild Proxy
// Leitet JPEG durch, wandelt PNG/WebP via php-gd in JPEG um.
// Liegt in html/ (nicht htmlauth/) → kein Login nötig (Zugriff vom ESP).
$url = isset($_GET['url']) ? trim($_GET['url']) : '';
if ($url === '') {
    http_response_code(400);
    exit;
}
// Sicherheitsreview 2026-11-27 (Punkt 1): w/h waren bisher nach oben
// unbegrenzt — imagecreatetruecolor() mit absichtlich riesigen Werten
// (z.B. ?w=100000&h=100000) ist ein Speicher-DoS. Echte Cover brauchen nie
// mehr als 600px (siehe MiraiPanel-LCD cover_decoder.h), 800 ist grosszuegig.
$target_w = isset($_GET['w']) ? max(1, min(800, (int)$_GET['w'])) : 0;
$target_h = isset($_GET['h']) ? max(1, min(800, (int)$_GET['h'])) : 0;

// Sicherheitsreview 2026-12-03 (M1, KRITISCH): dieser Endpunkt holte jede
// http(s)-URL ohne jede Ziel-Prüfung - auch 127.0.0.1 und jede LAN-Adresse.
// Da er in html/ liegt (kein Login), konnte JEDER im LAN darüber bridge.js'
// eigenen, nur auf 127.0.0.1 lauschenden Zonen-Scan-Server (Port 17091,
// siehe startZoneScanServer()) ansprechen und so /setup-loxone-radio mit
// einer selbstgewählten Ziel-IP aufrufen lassen - die Bridge verbindet sich
// dann zu diesem Host und sendet im Zuge der Authentifizierung ein
// Miniserver-Admin-JWT (RSA-verschlüsselt mit einem vom ZIEL gelieferten
// Public Key), das der Angreifer mit seinem eigenen privaten Schlüssel
// entschlüsseln kann.
//
// KORREKTUR (2026-12-15, auf Hardware gefunden): die Behauptung oben
// ("echte Cover-URLs sind IMMER öffentlich erreichbar") war falsch - genau
// das war schon als offener Punkt vermerkt (project_cover_proxy_hmac_
// signature_todo). MiraiPanel-LCDs audio_favs.h (cover_proxy_url()) baut für
// Sonn-Core-native Favoriten OHNE externe coverurl bewusst eine LOKALE URL
// ("http://<audio_server_ip>:7090/api/v1/zones/<zone>/cover..." - siehe
// project_cover_decoder_architecture: "lokaler Sonn-Core-Endpunkt statt
// externer CDN"), die dieser Filter seitdem fälschlich blockierte (HTTP 400,
// Cover blieb leer). Deshalb jetzt eine eng gefasste Ausnahme: NUR Port 7090
// mit genau diesem Pfad-Muster darf eine private Adresse sein - Port 17091
// (die eigentliche Schwachstelle oben) ist davon nie betroffen, jeder
// andere Pfad auf 7090 bleibt ebenfalls blockiert.
function is_public_http_url(string $url) {
    $p = @parse_url($url);
    if (!$p || !in_array($p['scheme'] ?? '', ['http', 'https'], true) || empty($p['host'])) return false;
    if (isset($p['user']) || isset($p['pass'])) return false; // kein userinfo@-Teil
    $host = $p['host'];
    $port = $p['port'] ?? (($p['scheme'] === 'https') ? 443 : 80);

    $is_sonncore_zone_cover = $port === 7090
        && preg_match('#^/api/v1/zones/[^/]+/cover$#', $p['path'] ?? '');
    if (!$is_sonncore_zone_cover && !in_array($port, [80, 443, 8080, 8443], true)) return false;

    // IP-Literal direkt prüfen, sonst auflösen (gethostbynamel) - JEDE
    // aufgelöste Adresse muss öffentlich sein (verhindert auch simples
    // DNS-Rebinding auf eine Mischung aus öffentlichen/privaten A-Records) -
    // außer im Sonn-Core-Ausnahmefall oben, wo eine private Adresse genau
    // der erwartete, einzig sinnvolle Fall ist.
    $ips = filter_var($host, FILTER_VALIDATE_IP) ? [$host] : (@gethostbynamel($host) ?: []);
    if (!$ips) return false;
    if ($is_sonncore_zone_cover) return true;
    foreach ($ips as $ip) {
        if (!filter_var($ip, FILTER_VALIDATE_IP, FILTER_FLAG_NO_PRIV_RANGE | FILTER_FLAG_NO_RES_RANGE)) return false;
    }
    return true;
}
if (!is_public_http_url($url)) {
    http_response_code(400);
    exit;
}

// ── Output-Cache: fertig resized+re-encodetes JPEG, pro URL+Zielgröße ──
// Cover-URLs (TuneIn etc.) tragen i.d.R. einen Cache-Buster-Query-Parameter
// (z.B. "?t=160097") — ändert sich das Motiv, ändert sich die URL. Der
// Cache-Key ist damit implizit content-adressiert und kann lange (statt nur
// 30s wie vorher der reine Quell-Cache) gültig bleiben. Zusätzlich werden
// jetzt ETag/Last-Modified gesendet: ESPHomes online_image-Komponente
// unterstützt If-None-Match/If-Modified-Since nativ (siehe
// esphome/components/online_image/online_image.cpp) — vorher hat dieser
// Proxy nie welche geschickt, jede Anfrage hat also immer voll neu resized
// und encodiert, obwohl derselbe Sender oft mehrfach pro Session geladen
// wird. Spart bei Cache-Hit sowohl das GD-Resize hier als auch den
// Full-Download + JPEG-Decode auf dem ESP32 (nur noch ein 304 statt Body).
$out_cache_dir = sys_get_temp_dir() . '/miraibridge_cover_out';
$out_cache_key = md5($url . '|' . $target_w . 'x' . $target_h);
$out_cache_file = $out_cache_dir . '/' . $out_cache_key . '.jpg';
$out_cache_max_age = 30 * 86400; // reine Aufräum-Frist, keine Gültigkeits-TTL

if (is_file($out_cache_file)) {
    $mtime = filemtime($out_cache_file);
    $etag = '"' . $out_cache_key . '-' . $mtime . '"';
    $last_modified = gmdate('D, d M Y H:i:s', $mtime) . ' GMT';

    $if_none_match = $_SERVER['HTTP_IF_NONE_MATCH'] ?? '';
    $if_modified_since = $_SERVER['HTTP_IF_MODIFIED_SINCE'] ?? '';
    $not_modified = ($if_none_match === $etag)
        || ($if_modified_since !== '' && @strtotime($if_modified_since) >= $mtime);

    header('ETag: ' . $etag);
    header('Last-Modified: ' . $last_modified);
    if ($not_modified) {
        http_response_code(304);
        exit;
    }

    header('Content-Type: image/jpeg');
    header('Content-Length: ' . filesize($out_cache_file));
    header('Cache-Control: public, max-age=86400');
    readfile($out_cache_file);
    exit;
}

// Quell-Bytes kurz cachen: pro Titelwechsel fragt das Panel dieselbe
// externe URL zweimal ab (600x600 fürs Overlay, 140x140 fürs Klein-Cover).
// Ohne Cache holt jede Anfrage das Original erneut von der CDN — der
// zweite Request kostet dann nur noch Resize+Encode, keinen externen
// Roundtrip mehr. TTL kurz halten (Cover ändert sich nur bei Titelwechsel,
// aber soll auch nicht ewig hängen bleiben falls sich die URL mal ändert
// ohne dass ein Request dazwischen kommt).
$cache_dir = sys_get_temp_dir() . '/miraibridge_cover_src';
$cache_file = $cache_dir . '/' . md5($url) . '.bin';
$cache_ttl = 30; // Sekunden

$data = false;
if (is_file($cache_file) && (time() - filemtime($cache_file)) < $cache_ttl) {
    $data = @file_get_contents($cache_file);
}

$t_fetch_start = microtime(true);
$fetch_ms = 0;
if ($data === false || strlen($data) < 8) {
    // Sicherheitsreview 2026-11-27 (Punkt 1): Download-Groesse war bisher
    // unbegrenzt (file_get_contents() liest alles in den Speicher) - Cover-
    // Thumbnails sind winzig, 4 MB ist grosszuegig, bricht aber eine
    // absichtlich riesige Antwort ab statt sie komplett zu laden.
    $max_bytes = 4 * 1024 * 1024;

    // Sicherheitsreview 2026-12-03 (M1): "follow_location" war bisher nicht
    // gesetzt (PHP-Default = automatisch folgen) - eine zum Fetch-Zeitpunkt
    // als öffentlich validierte URL könnte per Redirect trotzdem auf
    // 127.0.0.1/LAN umleiten. Jetzt manuell folgen, mit erneuter Prüfung pro
    // Hop (max. 3), statt dem automatischen, ungeprüften PHP-Verhalten zu
    // vertrauen.
    $current_url = $url;
    $data = false;
    $http_code = 0;
    for ($hop = 0; $hop < 4; $hop++) {
        $ctx = stream_context_create(['http' => [
            'timeout'         => 8,
            'user_agent'      => 'ESPHome-CoverProxy/1.0',
            'ignore_errors'   => true,
            'follow_location' => 0,
        ]]);
        $fh = @fopen($current_url, 'rb', false, $ctx);
        if ($fh === false) { $data = false; break; }

        $headers = stream_get_meta_data($fh)['wrapper_data'] ?? [];
        $status_line = $headers[0] ?? '';
        preg_match('#^HTTP/\S+\s+(\d+)#', $status_line, $sm);
        $http_code = isset($sm[1]) ? (int) $sm[1] : 0;

        if (in_array($http_code, [301, 302, 303, 307, 308], true)) {
            fclose($fh);
            $location = null;
            foreach ($headers as $h) {
                if (stripos($h, 'Location:') === 0) { $location = trim(substr($h, 9)); break; }
            }
            if (!$location) { $data = false; break; }
            // Relative Redirects (selten bei CDNs, aber moeglich) gegen die
            // aktuelle URL aufloesen, dann erneut validieren.
            $resolved = @parse_url($location) && isset(parse_url($location)['host'])
                ? $location
                : (function () use ($current_url, $location) {
                    $base = parse_url($current_url);
                    return ($base['scheme'] ?? 'http') . '://' . ($base['host'] ?? '') . $location;
                })();
            if (!is_public_http_url($resolved)) { $data = false; break; }
            $current_url = $resolved;
            continue;
        }

        $buf = '';
        while (!feof($fh)) {
            $chunk = fread($fh, 65536);
            if ($chunk === false) { $buf = false; break; }
            $buf .= $chunk;
            if (strlen($buf) > $max_bytes) { $buf = false; break; }
        }
        fclose($fh);
        $data = $buf;
        break;
    }

    $fetch_ms = (int) round((microtime(true) - $t_fetch_start) * 1000);
    if ($data === false || strlen($data) < 8) {
        error_log(sprintf('cover_proxy: FETCH FEHLGESCHLAGEN nach %dms url=%s', $fetch_ms, $url));
        http_response_code(502);
        exit;
    }
    if (!is_dir($cache_dir)) @mkdir($cache_dir, 0755, true);
    @file_put_contents($cache_file, $data);

    // Beiläufige Bereinigung statt Cronjob: bei ~5% der Requests, die eh
    // schon einen externen Fetch machen, abgelaufene Cache-Dateien löschen
    // (Quell-Cache nach cache_ttl, Output-Cache nach out_cache_max_age).
    if (mt_rand(1, 20) === 1 && is_dir($cache_dir)) {
        foreach (glob($cache_dir . '/*.bin') ?: [] as $f) {
            if (time() - filemtime($f) > $cache_ttl) @unlink($f);
        }
        foreach (glob($out_cache_dir . '/*.jpg') ?: [] as $f) {
            if (time() - filemtime($f) > $out_cache_max_age) @unlink($f);
        }
    }
}

// Sicherheitsreview 2026-12-03 (M1): Quellbild-Dimensionen wurden bisher nie
// geprüft, nur die Ausgabegröße (w/h-Parameter oben) - ein paar KB kleines,
// aber absichtlich riesig codiertes Bild (Dekompressionsbombe) hätte
// imagecreatefromstring() trotzdem auf volle Auflösung im Speicher
// entpacken lassen. Cover brauchen nie mehr als wenige hundert Pixel.
$size = @getimagesizefromstring($data);
if ($size === false || $size[0] <= 0 || $size[1] <= 0 || $size[0] > 4000 || $size[1] > 4000
    || ($size[0] * $size[1]) > 4000000) {
    error_log(sprintf('cover_proxy: Quellbild abgelehnt (Größe %s) url=%s', $size ? "{$size[0]}x{$size[1]}" : 'unlesbar', $url));
    http_response_code(400);
    exit;
}

// Alle Formate (auch JPEG) via php-gd re-encodieren → garantiert Baseline-JPEG
// Progressive JPEGs (TuneIn CDN) würden sonst den ESP32-Decoder crashen
if (function_exists('imagecreatefromstring') && function_exists('imagejpeg')) {
    $img = @imagecreatefromstring($data);
    if ($img !== false) {
        // Transparenz für PNG/WebP: weißen Hintergrund unterlegen; optional skalieren
        $w = imagesx($img);
        $h = imagesy($img);
        $ow = ($target_w > 0) ? $target_w : $w;
        $oh = ($target_h > 0) ? $target_h : $h;
        $bg = imagecreatetruecolor($ow, $oh);
        imagefill($bg, 0, 0, imagecolorallocate($bg, 255, 255, 255));
        if ($ow !== $w || $oh !== $h) {
            imagecopyresampled($bg, $img, 0, 0, 0, 0, $ow, $oh, $w, $h);
        } else {
            imagecopy($bg, $img, 0, 0, 0, 0, $w, $h);
        }
        imagedestroy($img);

        // Content-Length senden: ESPHome online_image braucht known size
        // für JPEG-Dekodierung (resize download buffer). Chunked transfer → Deadlock.
        // Qualität 85→75: bei Cover-Thumbnail-Größen visuell kaum ein
        // Unterschied, aber spürbar kleinere Datei → schnellerer Transfer
        // und schnelleres Decodieren auf dem ESP32.
        ob_start();
        imagejpeg($bg, null, 75);
        $jpeg = ob_get_clean();
        imagedestroy($bg);

        // Output-Cache schreiben + darauf mtime fixieren, damit der ETag,
        // den wir jetzt ausliefern, exakt zu dem passt, den ein Cache-Hit
        // beim nächsten Request aus filemtime() ableiten würde.
        if (!is_dir($out_cache_dir)) @mkdir($out_cache_dir, 0755, true);
        @file_put_contents($out_cache_file, $jpeg);
        $mtime = time();
        @touch($out_cache_file, $mtime);

        header('Content-Type: image/jpeg');
        header('Content-Length: ' . strlen($jpeg));
        header('ETag: "' . $out_cache_key . '-' . $mtime . '"');
        header('Last-Modified: ' . gmdate('D, d M Y H:i:s', $mtime) . ' GMT');
        header('Cache-Control: public, max-age=86400');
        echo $jpeg;
        exit;
    }
}

// Fallback: raw durchreichen (ESP schlägt fehl → on_error)
http_response_code(502);
