# Docktor 40A9

**Firmware-Update für das Lenovo ThinkPad USB-C Dock (40A9) vom Handy aus. Ohne Windows, ohne .exe, ohne Terminal.**

Lenovos Updater braucht einen Windows-PC mit Adminrechten. Die Chips im Dock hören aber auf ganz normales USB. Docktor spricht sie direkt vom Android-Handy an: Dock ans Netzteil, USB-C-Kabel ans Handy, auf „Dock prüfen“ tippen.

![Docktor zeigt die Chips des Docks als Platine, drei davon sind veraltet](docs/screenshot.png)

## Was geht

| Chip | Ziel (Paket 3.7.04) | Prüfen | Schreiben |
|---|---|---|---|
| Audio, CX2198x | 04-0E-99 | auf zwei echten Docks erprobt\* | auf zwei echten Docks erprobt\* |
| Bridge, CY7C65210 | 0.1.0.23 | erprobt\* | auf einem echten Dock erprobt\* |
| USB-Hubs, 2 × HX3 | 1.14.7.183 | erprobt\* | nur simuliert |
| USB-PD, CCG4 | 1.3.40 | erprobt\* | nur simuliert |
| Display-Hub, VMM2322 | 3.13.005 | [Linux-Stick](linux-dp-hub/LIESMICH.md) | nur simuliert |

\* Mit den Termux-Skripten, aus denen dieses Projekt entstanden ist. **Die App selbst lief noch an keinem echten Dock.**

Nur simuliert erprobte Schreibwege sind in der App abgewählt und gekennzeichnet.

## Loslegen mit der Android-App

1. `docktor-40a9.apk` aus dem neuesten Lauf unter **Actions** laden und installieren. Android fragt dabei nach der Erlaubnis für unbekannte Apps.
2. Lenovos Paket `usbcdkfw3704_2.exe` entpacken, die sieben Dateien aus der Liste in der App aufs Handy kopieren und dort auswählen, einzeln oder als ZIP. `FWUpdate0099.exe` wird dabei nur als Datei gelesen, nie ausgeführt.
3. Dock ans Netzteil, dann ans Handy. **Dock prüfen.** Dieser Schritt schreibt nichts.
4. Veraltete Chips auswählen, aktualisieren, Dock nach Anweisung vom Strom trennen.

„Ohne Dock ausprobieren“ zeigt den ganzen Ablauf an einem simulierten Dock.

## Die Seite für Chrome

Der Ordner `web/` ist dieselbe Oberfläche als Webseite. USB-Hubs, USB-PD und der Bridge-Flash laufen über WebUSB. Audio und der Wechsel in den Wartungsmodus sind HID, und das sperrt WebUSB. Dafür braucht es WebHID: in Chrome für Android ab Version 158 und Android 17. Ob das Dock darüber antwortet, ist ungetestet. Im Zweifel die App nehmen.

Die Seite muss über `https://` oder `localhost` kommen, ein Doppelklick auf `index.html` reicht nicht.

## Schutz vor kaputten Docks

- Geschrieben werden nur Dateien, deren SHA-256 zum Lenovo-Paket 3.7.04 passt.
- Neuere Firmware wird nie überschrieben. Es gibt Docks mit 1.3.45 und 1.17.7.183.
- Alles Geschriebene wird zurückgelesen, beim CCG4 prüft der Chip selbst. Bridge und USB-Hubs werden vorher gesichert.
- Beim CCG4 wird nur der Firmware-Platz beschrieben, der gerade nicht läuft. Der laufende bleibt als Rückfall.
- Ein abgebrochenes Audio- oder Bridge-Update wird erkannt und fortgesetzt.

Trotzdem gilt: Ein Firmware-Update kann ein Gerät zerstören. Benutzung auf eigenes Risiko, und nur an Docks, über die du bestimmen darfst.

## Keine Firmware im Repository

Lenovos Lizenzvereinbarung untersagt das Weiterverbreiten. Die `.gitignore` hält die Dateien draußen.

## Entwickeln

```
npm test                                        # simuliertes Dock
FIRMWARE_DIR=/pfad/zum/paket npm test           # zusätzlich mit den Originaldateien
tools/build-apk.sh                              # APK nach build/
```

`web/js/dock.js` kennt die Chips, `flow.js` die Reihenfolge, `usb.js` den Weg zum USB, `sim.js` das simulierte Dock. Die App ist eine dünne Hülle um `web/` ohne Internetzugriff. Details stehen in [docs/PROTOKOLL.md](docs/PROTOKOLL.md).

## Dank und Lizenz

Protokollwissen stammt aus [fwupd](https://github.com/fwupd/fwupd) (`synaptics-cxaudio`, `ccgx`, `synaptics-mst`), dem Linux-Treiber `ucsi_ccg` und eigenen Messungen. Code unter MIT, `linux-dp-hub/` unter LGPL-2.1-or-later. Kein Produkt von Lenovo.
