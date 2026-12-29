#!/bin/bash
# preupgrade.sh laeuft bei einem UPDATE (nicht bei der Erstinstallation) als
# User "loxberry", BEVOR LoxBerrys eigener Installer die vorherige Version
# entfernt ("purge_installation" in sbin/plugininstall.pl) - das loescht bei
# JEDEM Update komplett "config/plugins/miraibridge/", inklusive bridge.json,
# nicht nur bei einer Deinstallation. Gleicher Bug/gleicher Fix wie bei
# LoxBerry-Plugin-EaseeMQTT (siehe dessen preupgrade.sh) - hier auf Hardware
# bestaetigt: nach einem Plugin-Update war bridge.json komplett leer
# ("panels": []), alle Panel-/Raum-/Audio-Zuordnungen weg.
#
# 2026-12-15 auf Hardware bestaetigt: derselbe purge_installation-Mechanismus
# loescht auch "data/plugins/miraibridge/" - fataler Absturz direkt nach
# einem Update, weil mqtt-ca.crt (vom User per Web-UI hochgeladenes
# MQTT-TLS-Zertifikat, siehe api.php $MQTT_CA_FILE) fehlte und bridge.js
# ungefangen auf readFileSync() abbrach. Urspruenglich wurde data/plugins/...
# faelschlich fuer update-sicher gehalten (nur config/ war bis dahin
# getestet) - jetzt dieselbe Backup/Restore-Logik auch fuer diese Datei.
#
# Sichert bridge.json + mqtt-ca.crt an einen Ort ausserhalb von
# config/plugins/.../data/plugins/... - postroot.sh (das NACH der Neuanlage
# der Ordner laeuft) stellt beide wieder her. Siehe dort fuer die Gegenseite
# dieses Mechanismus.
#
# Echte Parameterreihenfolge (siehe plugininstall.pl, identisch zu
# postroot.sh): $1=tempfile $2=pname $3=pfolder $4=pversion $5=lbhomedir
# $6=tempfolder. $3 statt hart "miraibridge" verdrahtet, falls LoxBerry bei
# einer Name/Folder-Kollision einen anderen Ordnernamen vergibt (siehe
# EaseeMQTT-Kommentar in dessen postroot.sh fuer den Hintergrund).
LBHOMEDIR="${5:-/opt/loxberry}"
PFOLDER="${3:-miraibridge}"
CFGDIR="$LBHOMEDIR/config/plugins/$PFOLDER"
DATADIR="$LBHOMEDIR/data/plugins/$PFOLDER"
BACKUP_DIR="/tmp/miraibridge-preupgrade-backup"

mkdir -p "$BACKUP_DIR"
# 700: das Backup enthaelt auch den privaten Schluessel des WSS-Proxys.
chmod 700 "$BACKUP_DIR"
[ -f "$CFGDIR/bridge.json" ] && cp -a "$CFGDIR/bridge.json" "$BACKUP_DIR/bridge.json"
[ -f "$DATADIR/mqtt-ca.crt" ] && cp -a "$DATADIR/mqtt-ca.crt" "$BACKUP_DIR/mqtt-ca.crt"
# Selbstsigniertes Zertifikat des Babyfon-WSS-Proxys (bin/bridge.js
# ensureProxyCert()) - ginge sonst bei jedem Update verloren, die Bridge
# erzeugt dann ein neues und Browser/Babyfon-App zeigen erneut die
# Zertifikatswarnung (2026-12-29 beim Update auf beta.39 gesehen).
[ -d "$DATADIR/ssl" ] && cp -a "$DATADIR/ssl" "$BACKUP_DIR/ssl"

exit 0
