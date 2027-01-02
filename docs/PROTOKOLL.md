# Wie das Dock angesprochen wird

## USB-Identitäten

| VID:PID | Was | Wie man hinkommt |
|---|---|---|
| 17ef:3060 | Bridge im Normalbetrieb (Billboard, HID auf Interface 1) | Einschalten |
| 17ef:3063 | Audio (HID auf Interface 3) | Einschalten |
| 04b4:5218 | USB-I2C-Bridge, „Wartungsmodus“ | HID-Output-Report `EE BC A6 B9 A8` an 3060 |
| 04b4:00fa | Bootloader der Bridge | HID-Output-Report `EE BC A6 B2 B9` an 3060 |

Zurück geht es, indem das Dock 10 Sekunden ohne Strom ist.

## Audio

Output-Report 4 (39 Byte): ID, Flags, Länge, Adresse (Big Endian), bis zu 32 Byte Daten. Flags: `0x20` EEPROM, `0x40` Schreiben. Antwort in Input-Report 5 per GET_REPORT.

Vor dem Schreiben Bit 7 in RAM `0x1000` setzen, danach löschen. Der Patch setzt zuerst die Signatur bei `0x14` auf 0 und am Ende auf `0x50`. Die Version bei `0x22` ist viel früher geschrieben. Deshalb zählt nur beides zusammen als fertig.

Der Patch steckt als zlib-Strom in `FWUpdate0099.exe`. Jeder Tabelleneintrag ist `Offset, Größe, gepackte Größe, Name`.

## Bridge

Version: Feature-Report `EF`, 16 Byte, ohne vorangestellte Report-ID: `00 01 00 00 | 17 00 00 00 | 7C 61 6C 60 | …`, also 0.1.0.23 und die Prüfsumme der Firmware.

Bootloader: `E2` verbinden, `B2` lesen, `B3` 128 Byte schreiben, `BA` prüfen. Firmware ab `0x2200`, Konfiguration ab `0x1800`.

## I2C über die Bridge

`C6` kündigt Schreiben an, `C7` Lesen. wValue = (Adresse | Port << 7) << 8 | Flags, wIndex = Länge. Daten per Bulk, Status per Interrupt.

`C8` liest den Status (Bit 0: Fehler), `C9` setzt zurück, beide mit wValue = Port << 15 | Richtung (0 oder 1).

Gemessen: Nach einem unbeantworteten Lesen (leere Daten, Status `25 01 00`) ist der Port tot, bis die Pipes gelöscht sind und `C9` für beide Richtungen kam. Schreiben mit Stop meldet auch ohne Chip Erfolg. Lesen von 32 Byte lief in den Timeout, 16 und 28 Byte gingen.

- Port 0, `0x51`: EEPROM USB-Hub 1. Port 1, `0x51`: EEPROM USB-Hub 2. Version als Little Endian bei `0x2C`.
- Port 0, `0x08`: CCG4 mit HPI.

## CCG4

`0x0000` Modus (Bits 0 und 1: laufender Platz), `0x0010` Versionen, `0x000A` Schreibmodus, `0x0200` Zeilenpuffer, `0x000C` Zeile schreiben, `0x000B` prüfen, `0x007E` Antwort. **Erfolg ist `0x02`**, nicht 0.

Ablauf: Metadatenzeile des nicht laufenden Platzes leeren, alle Zeilen schreiben, Metadaten zuletzt, prüfen. Der zweite Platz kommt erst dran, wenn nach dem Neustart der neue läuft.

## Display-Hub

Lenovo beschreibt ihn über DisplayPort-AUX, das Android, WebUSB und WebHID nicht freigeben. Die App versucht stattdessen I2C an 0x39 und gibt das Schreiben nur frei, wenn alle Prüfungen stimmen (README 3.6). Siehe `linux-dp-hub/`.

**Zweiter Weg über I2C, an zwei gemessenen 40A9 ohne Antwort** (`web/js/dphub.js`):

| Baustein | Herkunft | Sicherheit |
|---|---|---|
| Synaptics-Hubs lassen sich über USB und I2C aktualisieren | fwupd, Plugin `dell-dock` (Dell WD19 und Nachfolger) | belegt, aber für andere Hub-Familien |
| Adresse `0x39` (8 Bit: `0x72`) | Vorgabewert in Lenovos `VmmUpdater.exe`, gleicher Wert in fwupd | belegt als Vorgabe |
| Register `0x200114` gibt es in der Familie Leaf | Lenovos `VmmUpdater.exe` unterscheidet damit Leaf von Tesla | belegt |
| Briefkasten ab `0x200110`, Auslöser `0x2000FC` | fwupd, Familie Panamera | für Leaf abgeleitet |
| Leitungen 7, 5, 10, 6, 11 über `0xDB` | Disassemblierung von `ccg4_dock_fw_update.exe -g` | belegt |
| Das 40A9 nimmt davon 7, 10 und 11 an, 5 und 6 nicht | echtes 40A9. Lenovos Programm ignoriert abgelehnte Leitungen | gemessen |
| Auf 0x39 antwortet niemand, mit keiner Kombination der Leitungen 7, 10 und 11 | zwei echte 40A9, App 0.3.3: NAK `a5 04 00` auf beiden Ports, mit und ohne Stop, während das EEPROM 0x51 jedes Mal antwortete | gemessen |
| Kein unbekannter Chip auf 0x08 bis 0x77 antwortet auf einen Lesezugriff | dieselben Docks: Port 0 `0x08`, `0x51`, `0x59`, Port 1 `0x51`. `0x08` (CCG4) antwortet auf reines Lesen nicht immer, sein Fehlen mit gesetzten Leitungen sagt also nichts | gemessen |
| Einschränkungen | zwei Docks, ein Handy, kein Bild am Monitor während der Suche, Leitungen 5 und 6 nicht setzbar. Chips, die reines Lesen ablehnen, bleiben auf anderen Adressen als 0x39 unsichtbar | |
| Der Display-Hub ist auch unter Windows kein USB-Gerät | ein Intel-ThinkPad mit Standardrechten, Dock im Normalbetrieb: Hubs `17ef:101f`, `1020`, `1021`, `1025`, `1026`, Ethernet `3062`, Audio `3063`, Billboard/Bridge `3060`, sonst nichts vom Dock | gemessen, nur Geräteliste |
| Lenovos `VmmUpdater.exe` nutzt AUX über die Grafiktreiber | Zeichenketten in der Datei: `Igfxext` (Intel), `ADL_Display_NativeAUXChannel_Access` (AMD), `nvapi_QueryInterface` (NVIDIA); Manifest `asInvoker`; kein eigener Kernel-Treiber gefunden | belegt für die Datei, nicht ausgeführt |
| Ältere Suchläufe (App 0.3.1 und 0.3.2) | Nach jedem Zurücksetzen zählten Handy und Bridge ihre USB-Pakete verschieden (DATA0/DATA1), die Bridge verwarf Pakete als Wiederholung | ungültig, behoben in 0.3.3 |

**Ergebnis:** Der I2C-Weg, den fwupd bei Dell-Docks nutzt, ist am 40A9 wahrscheinlich nicht vorhanden. Es bleibt DisplayPort-AUX, siehe `linux-dp-hub/`. Ein Werkzeug, das unter Windows nur USB spricht, hätte dieselbe stumme Adresse vor sich.

Geräteliste zum Nachmessen, liest nur (`InstanceId` kann Seriennummern enthalten, vor dem Weitergeben kürzen):

```powershell
Get-PnpDevice -PresentOnly | Where-Object { $_.InstanceId -match 'VID_(17EF|04B4)' } | Format-List Status, Class, FriendlyName, InstanceId
```

Ablauf, falls doch ein Hub antwortet: Hub an `0x39` suchen, notfalls mit gesetzten Leitungen. Board-Kennung `0x0213` prüfen, Flash zweimal lesen, Prüfsumme des Hubs vergleichen. Erst wenn das alles stimmt, gibt die App das Schreiben frei: Sicherung ablegen, 32 Bytes hinter der Firmware zur Probe schreiben (`0xFF80` aufwärts, nur wo leer), ganzen Chip löschen (Befehl `0x14`, Länge 2, `FF FF`), 5 s warten, in 32-Byte-Blöcken schreiben, Prüfsumme und Inhalt vergleichen. Bisher nur gegen einen simulierten Hub erprobt.
