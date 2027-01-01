# 40A9 Display-Firmware (DP-Hub 3.13.005) vom Linux-Stick

Aktualisiert den DisplayPort-Hub im Lenovo ThinkPad USB-C Dock Gen 1 (40A9). Kein Windows, keine .exe, keine getippten Befehle. **Noch an keinem echten Dock getestet**, nur gegen einen simulierten Chip.

## Was man braucht

- Einen Rechner, dessen Besitzer du bist oder den die IT dafür freigibt. Er muss von USB starten dürfen und Bild über USB-C ausgeben. Intel- oder AMD-Grafik, kein NVIDIA.
- Einen Stick mit Ubuntu 24.04 Desktop ("Ubuntu ausprobieren") und einen zweiten Stick (FAT32/exFAT) mit diesem Paket.
- Dock am eigenen Netzteil, Monitor am Dock angeschlossen und eingeschaltet, Laptop am Strom.

Auf einem verwalteten Firmenlaptop bitte nicht am BIOS oder an BitLocker vorbei starten, sondern die IT fragen.

## Ablauf

1. Ubuntu vom Stick starten, "Ausprobieren" wählen, Dock anstecken.
2. Diesen Ordner vom zweiten Stick auf den Schreibtisch kopieren. Die Lenovo-Datei `leaf_firmware_duce_Ver3_13_005.eeprom` muss mit im Ordner liegen, sie ist hier nicht enthalten.
3. Im Ordner Rechtsklick auf `dphub_gui.py`, "Als Programm ausführen".
4. **Prüfen.** Zeigt die Version. Steht dort 3.13.005, ist nichts zu tun.
5. **Backup** auf den zweiten Stick. Das Backup gehört nur zu diesem einen Dock.
6. **Update.** Nichts abziehen, bis "Geschrieben und geprueft" erscheint.
7. Dock-Netzteil 10 Sekunden trennen, wieder anschließen, erneut **Prüfen**.

Für das erste Dock: nur Schritte 1 bis 5 machen und das Ergebnis ansehen, bevor etwas geschrieben wird.

## Wenn etwas schiefgeht

Der Chip hat in dieser Familie nur einen Firmware-Platz. Es gibt keine automatische Rückfallversion.

1. **Meldung während des Schreibens:** Das Programm versucht es dreimal und schreibt dann selbst das Backup zurück. Ohne geprüften Inhalt startet es den Hub nicht neu. Nichts abziehen, "Wiederherstellen" wählen.
2. **Dock hat nach dem Neustart kein Bild:** Dock anstecken, Monitor dran lassen, "Wiederherstellen" mit dem Backup dieses Docks. Das geht, solange der Hub über DP-AUX noch antwortet.
3. **Hub wird gar nicht mehr gefunden:** Netzteil trennen, andere USB-C-Buchse, anderer Monitoranschluss, dann ein Intel-Rechner. Danach Lenovos Windows-Werkzeug auf einem freigegebenen PC.
4. **Letzte Möglichkeit:** Dock öffnen und den Flash-Baustein mit einem SPI-Programmiergerät (z. B. CH341A) mit dem Backup beschreiben. Den Baustein haben wir nicht identifiziert.

USB, Ethernet, Ton und Laden laufen über andere Chips und sollten auch bei defektem Display-Hub weitergehen (Annahme).

## Technik

Protokoll nach dem fwupd-Plugin `synaptics-mst`: Fernsteuerregister ab DPCD 0x4B0, Flash lesen 0x30, schreiben 0x20, löschen 0x14, Prüfsumme 0x11. Geschrieben wird nur bei Board-ID 0x0213, passendem SHA-256 der Lenovo-Datei und einem Backup, das mit dem Dock übereinstimmt.

fwupd selbst überspringt das Dock: Für Board-ID 531 (0x0213) fehlt dort ein Eintrag. Es macht außerdem kein Backup.

Offener Punkt: Lenovos Skript setzt vor der Erkennung eine Leitung am USB-Chip des Docks (`ccg4_dock_fw_update.exe -g 1`, danach `-g 0`). Dieses Werkzeug tut das nicht. Wird der Hub trotz Monitor nicht gefunden, ist das der erste Verdacht.

`test_core.py` prüft den Ablauf gegen den simulierten Chip.

Lizenz dieses Ordners: LGPL-2.1-or-later, weil das Protokoll aus fwupd nachgebaut ist.
