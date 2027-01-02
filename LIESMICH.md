# Docktor 40A9

**Firmware-Update für das Lenovo ThinkPad USB-C Dock (40A9) vom Handy aus — ohne Windows, ohne `.exe`, ohne Terminal.**

*[English version: README.md](README.md)*

![Docktor zeigt die Chips des Docks als Platine, drei davon sind veraltet (simuliertes Dock)](docs/screenshot.png)

---

## Kurzfassung

Das Lenovo ThinkPad USB-C Dock Gen 1 (Modell **40A9**, Codename *Duce*) liefert seine Firmware nur als Windows-Installer, der Adminrechte braucht und mehrere `.exe`-Helfer startet. Auf einem verwalteten Rechner, dessen Gruppenrichtlinie weder Höherrechtung noch `.exe`-Ausführung erlaubt, läuft dieser Installer gar nicht — und trotzdem muss die Firmware des Docks aktualisiert werden.

Dieses Projekt beschreibt, wie fünf der sechs aktualisierbaren Chips im 40A9 über ganz normale USB-Control-, Bulk- und HID-Transfers erreichbar sind, und setzt diese Transfers so um, dass sie sich von einem Android-Handy ohne Root über USB-OTG ansteuern lassen — entweder über eine kleine native App (eine dünne WebView-Hülle um eine USB-Brücke) oder, wo der Browser es erlaubt, über WebUSB + WebHID in Chrome. Kein Teil von Lenovos Windows-Werkzeugkette wird gebraucht.

Das Repository dokumentiert die vollständige Chip-Karte, das Protokoll jedes Chips auf Byte-Ebene, die genaue Update-Reihenfolge, die Sicherungen und zwei konkrete Fehler, die wir in dem Feldskript gefunden haben, aus dem diese Arbeit entstand. Lesen und Schreiben der Audio- und Bridge-Chips sind mit den Termux-Vorgängerskripten an echten Docks erprobt (Audio an zwei, Bridge an einem); die Schreibwege für USB-Hubs, USB-PD und Display-Hub sind bislang **nur gegen einen Simulator geprüft**. Diese Grenze steht an jeder Aussage und ist in der App selbst durchgesetzt.

**Schlagworte:** Lenovo 40A9, ThinkPad USB-C Dock, Duce, Firmware-Update, USB-OTG, WebUSB, WebHID, Cypress CY7C65210, Infineon/Cypress CCG4, USB-PD, Cypress HX3, Conexant CX2198x, Synaptics VMM2322 Leaf, MST-Hub, fwupd, Firmware flashen ohne Terminal, Android.

---

## 1. Hintergrund — warum es das gibt

Lenovo verteilt `usbcdkfw3704_2.exe` (Firmware-Paket **3.7.04**, die letzte öffentliche Version für dieses Dock). Es entpackt sich in mehrere Einzel-Updater — `FWUpdate0099.exe` (Audio), `ccg4_dock_fw_update.exe` (Bridge, USB-Hubs und USB-PD) und `VmmUpdater.exe` (Display-Hub) — alles Windows-Programme. Die Updater selbst verlangen keine Höherrechtung (im Manifest steht `asInvoker`), Helfer im selben Paket aber schon (`requireAdministrator`), und wo eine Richtlinie `.exe`-Dateien sperrt, startet keines davon.

In einer abgeriegelten Flotte ist dieser Weg zu. Die einzige Hardware, über die der Anwender sicher bestimmt, ist das Handy in seiner Tasche. Die Frage, die dieses Projekt beantwortet, ist: **Lässt sich das Dock von diesem Handy aktualisieren, mit den Werkzeugen, die ein normaler Benutzer tatsächlich ausführen darf?**

Für Audio und Bridge haben Skripte auf dem Handy das an echten Docks schon geschafft. Für den Rest gibt es Code, der gegen einen Simulator besteht. **Die App selbst hat an echten Docks bisher nur gelesen (zwei 40A9, Versionen aller Chips außer dem Display-Hub), aber noch nichts geschrieben.** Dieses Dokument ist so geschrieben, dass eine fachkundige Person das Ergebnis ohne die ursprünglichen Chat-Protokolle oder Skripte nachbauen könnte.

---

## 2. Das untersuchte Gerät

| Eigenschaft | Wert |
|---|---|
| Modell | Lenovo ThinkPad USB-C Dock Gen 1, **40A9** |
| Codename | Duce / Duce G4 |
| Firmware-Paket | 3.7.04 (letztes öffentliches; ein späteres 3.9.x gibt es, aber ohne öffentlichen Download) |
| Upstream | USB-C zum Rechner |
| Downstream | 3x USB 3.0, 2x USB 2.0, GbE, 2x DisplayPort, VGA, 3,5-mm-Audio |

### Chip-Karte

| Funktion | Chip | Version in 3.7.04 | USB-Kennung / Zugang |
|---|---|---|---|
| Audio-Codec | Conexant **CX2198x** | `04-0E-99` | `17ef:3063`, HID (Schnittstelle 3) |
| Billboard / I2C-Bridge | Cypress **CY7C65210** | `0.1.0.23` | `17ef:3060` HID -> Wartung `04b4:5218` -> Boot-Loader `04b4:00fa` |
| USB-Hubs (x2) | Cypress **HX3** | `1.14.7.183` | I2C hinter der Bridge, EEPROM auf `0x51` an Port 0 und 1 |
| USB Power Delivery | Cypress/Infineon **CCG4** | `1.3.40` | I2C (HPI) hinter der Bridge, `0x08` an Port 0 |
| Display-Hub (MST) | Synaptics **VMM2322** "Leaf" | `3.13.005` | DisplayPort-AUX (Lenovos Weg). Über I2C auf `0x39` keine Antwort, siehe 3.6 |

---

## 3. Methoden

Die Protokolle wurden auf vier Arten gewonnen. Jede Aussage ist gekennzeichnet, woher sie stammt: **[gemessen]** an einem echten Dock, **[Hersteller]** aus Lenovos eigenen Batch-Dateien und Binaries, **[fwupd]** aus dem Open-Source-Projekt `fwupd` und dem Linux-Kernel, oder **[abgeleitet]** durch Schlussfolgern über die anderen hinweg und noch ohne Hardware-Bestätigung.

### 3.1 Moduswechsel — in den Wartungsmodus kommen

Das Dock startet als Billboard-Gerät `17ef:3060`. Ein einziger HID-**Output-Report `0xEE`** lässt es neu anmelden:

- `EE BC A6 B9 A8` -> **Wartungs-/Bridge-Modus** `04b4:5218` **[gemessen]**
- `EE BC A6 B2 B9` -> **Boot-Loader** `04b4:00fa` (Signatur `CYBL`) **[gemessen]**
- 10 Sekunden vom Strom bringt es zurück auf `17ef:3060` **[gemessen]**

Im Wartungsmodus öffnet die Cypress-Bridge einen USB<->I2C-Tunnel; darüber werden die Hubs und der USB-PD-Controller erreicht.

### 3.2 Audio — Conexant CX2198x über HID **[gemessen]**

HID-Output-Report 4 (39 Byte: Id, Flags, Länge, Adresse big-endian, <=32 Datenbytes) schreibt; Input-Report 5 (35 Byte) über `GET_REPORT` liest. Flag-Bits: `0x20` EEPROM, `0x40` Schreiben, `0x10` Adresse >= 64 KiB. Vor dem Schreiben wird Bit 7 im RAM bei `0x1000` "geparkt" und danach gelöscht. Der Patch (ein SREC-Strom, als zlib-Block aus `FWUpdate0099.exe` gezogen) setzt das Signaturbyte bei `0x14` (`0x50 = 'P'`) **zuletzt** und die Version bei `0x22`, sodass ein abgebrochenes Schreiben erkannt und fortgesetzt werden kann.

### 3.3 Bridge-Boot-Loader — Cypress CY7C65210 **[gemessen]/[fwupd]**

Vendor-Requests `0xE2` Verbinden / Trennen, `0xB2` Lesen, `0xB3` Schreiben von 128-Byte-Zeilen im Bereich `0x1800-0x8000`, `0xBA` Prüfen. Die Firmware lädt bei `0x2200`, die Konfiguration bei `0x1800`, additive Prüfsumme, `CYUS`/`CYACD`-Container. Der Versions-Feature-Report `0xEF` (16 Byte) trägt Build, Prüfsumme und Silicon-Id. Dieselbe `0xA6BC`-"Magie" taucht in Cypress' eigenem Boot-Loader auf und wird auch vom offenen Projekt [cyusb-hack](https://github.com/tai/cyusb-hack/blob/master/cyusprog.py) benutzt; die Bridge-Firmware trägt eine Prüfsumme, aber soweit wir sehen keine Signatur.

### 3.4 USB-PD — CCG4 über das I2C der Bridge (HPI) **[fwupd]/[abgeleitet]**

I2C über die Bridge nutzt Vendor-Out `0xC6` (Schreiben) / `0xC7` (Lesen), `wValue = (addr | port<<7)<<8 | flags`, `wIndex = Länge`, Nutzlast über Bulk, Status über Interrupt. Das HPI-Registermodell des CCG4 (Modus `0x0000`, Versionen `0x0010`, Flash betreten `0x000A` mit Signatur `'P'`, Zeilenpuffer `0x0200`, Zeile schreiben `0x000C` mit `'F'`, Prüfen `0x000B`, Antwort `0x007E`, wobei **Erfolg `0x02` ist, nicht `0x00`**) deckt sich mit dem Linux-Treiber `ucsi_ccg` und fwupds `fu-ccgx-hpi-device`. Der Chip hat zwei Firmware-Plätze (FW1/FW2); **geschrieben wird nur der gerade nicht laufende Platz**, sodass ein fehlgeschlagenes Update immer ein lauffähiges Abbild zurücklässt. Dieser Weg ist rekonstruiert und **nur simuliert** — noch an keinem echten Dock gelaufen.

**Drei Fallen am I2C-Port der Bridge [gemessen]:**

1. Ein Lesen, auf das kein Chip antwortet, endet leer mit Status `25 01 00`. Danach bleibt der Port tot, bis seine Pipes gelöscht sind und er den Reset `0xC9` für beide Richtungen bekommt. Ein Scan ohne das ist nach dem ersten Fehlschlag blind.
2. Ein Schreiben *mit Stop* an eine Adresse ohne Chip meldet trotzdem Erfolg. Nur ein Lesen oder ein Schreiben ohne Stop zeigt, ob dort ein Chip sitzt.
3. Lesen von 32 Byte lief in den Timeout, 16 und 28 Byte gingen.

### 3.5 USB-Hubs — HX3-EEPROM **[Hersteller]/[gemessen]**

64-Byte-Seiten auf I2C `0x51` an Port 0 (Ebene 1) und 1 (Ebene 2); die Version ist ein little-endian-u32 bei `0x2C`, Kopf `0x43591EB0`. Die Kopfseite wird **zuletzt** geschrieben, damit ein Teilschreiben auffällt. Gelesen wurde an echten Docks mit den Vorgängerskripten, geschrieben nur simuliert.

### 3.6 Display-Hub — Synaptics VMM2322 "Leaf" **[fwupd]/[abgeleitet]**

Lenovo beschreibt ihn über den DisplayPort-AUX-Kanal, den weder Android noch der Browser freigibt. Wir rekonstruieren einen **zweiten Weg über I2C auf Adresse `0x39`** (8 Bit: `0x72`) — den Vorgabewert in Lenovos `VmmUpdater.exe` und in fwupd — mit dem Briefkasten-Protokoll aus fwupds `dell-dock` (Panamera/WD19) und `synaptics-mst`: Briefkasten bei `0x200110`, Auslöser `0x2000FC`, Daten `0x200120`, Board-Kennung `0x0213`. Lenovos `ccg4_dock_fw_update.exe -g` hebt die GPIO-Leitungen 7, 5, 10, 6, 11 (Vendor-Out `0xDB`) vor der DisplayPort-Erkennung; wir tun dasselbe, wenn der Hub schweigt. **An den zwei gemessenen 40A9 antwortet dort niemand** (Ergebnis unten). Der Hub hat nur einen Firmware-Platz (kein Rückfall). Darum entscheidet die App offline auf dem Handy, ob sie das Schreiben überhaupt anbietet. Der Knopf erscheint nur, wenn der Hub antwortet, seine Board-Kennung `0x0213` ist, zwei vollständige Lesedurchgänge gleich sind, die Prüfsummen des Hubs für den ganzen Flash *und* für einen Teilbereich stimmen (das zeigt, dass Offset und Länge so gemeint sind, wie wir denken), der Inhalt eine gültige 40A9-Firmware älter als `3.13.005` ist, Lenovos Datei zu ihrer SHA-256 passt und die Sicherung gespeichert ist. Nach dem Knopfdruck wiederholt die App die Erkennung, schreibt zur Probe 32 Bytes in den unbenutzten Rest hinter der Firmware und löscht, schreibt und liest erst dann zurück. Scheitert das, schreibt sie die Sicherung zurück. Ein abgebrochenes Schreiben lässt sich mit der Sicherung in der App fortsetzen.

**Ergebnis, gemessen an zwei echten 40A9 mit App 0.3.3: an beiden negativ.** `0x39` lehnte jede Anfrage ab, auf beiden I2C-Ports, in allen acht Kombinationen der Leitungen 7, 10 und 11 und mit beiden Übertragungsarten, während das bekannte EEPROM auf `0x51` jedes Mal antwortete. Ein Lese-Scan von `0x08` bis `0x77` fand nur bekannte Chips. Der Weg, den fwupd bei Dell-Docks nutzt, ist an diesem Modell also wahrscheinlich nicht vorhanden. Es bleibt DisplayPort-AUX (siehe `linux-dp-hub/`).

Grenzen dieses Ergebnisses: zwei Docks und ein Handy; der Monitor zeigte während der Suche kein Bild, ein schlafender Hub ist also nicht ausgeschlossen; das Dock lehnt die Leitungen 5 und 6 ab; Chips, die reines Lesen verweigern, bleiben auf anderen Adressen unsichtbar. Suchläufe mit Versionen bis 0.3.2 sind ungültig, weil die App nach einem Fehler die USB-Pakete nur auf der Handyseite neu zählte.

**Dasselbe Bild unter Windows.** An einem Intel-ThinkPad mit Standardrechten listet Windows das Dock vollständig über USB auf: fünf Hub-Geräte (`17ef:101f`, `1020`, `1021`, `1025`, `1026`), Ethernet (`17ef:3062`), Audio (`17ef:3063`) und das Billboard-/Bridge-Gerät (`17ef:3060`). Kein Eintrag gehört zum Display-Hub. Das ist zu erwarten, denn er ist kein eigenes USB-Gerät. Ein Werkzeug, das nur USB spricht (WebUSB, PowerShell), wäre also auf dieselbe Bridge angewiesen wie das Handy, und dort blieb `0x39` stumm. Das war nur eine Bestandsaufnahme: ein Notebook, Dock im Normalbetrieb, kein Gerät geöffnet, nichts gesendet.

**Es bleibt DisplayPort-AUX über den Grafiktreiber.** Lenovos `VmmUpdater.exe` enthält Aufrufe an die Treiberschnittstellen von Intel, AMD und NVIDIA (`Igfxext`, `ADL_Display_NativeAUXChannel_Access`, NVAPI); einen Hinweis auf einen eigenen Kernel-Treiber haben wir nicht gefunden. Wo eine Richtlinie `.exe`-Dateien sperrt, läuft das Programm nicht. Ob Standardrechte für den AUX-Zugriff reichen, wo es laufen darf, ist ungeprüft. An einem verwalteten Rechner ist der richtige Weg, dass die IT Lenovos Paket ausführt; dieses Projekt bietet nichts, um solche Vorgaben zu umgehen.

Zwei Dinge lassen sich vorher nicht beurteilen: ob das **Löschen des Chips** an diesem Hub funktioniert und ob er **mit der neuen Firmware startet**. Beides zeigt sich erst, wenn es passiert. Alles steht in einer Protokolldatei, die einen Neustart der App übersteht.

Alle Register im Detail stehen in **[docs/PROTOKOLL.md](docs/PROTOKOLL.md)**.

---

## 4. Ergebnisse

### 4.1 Statustabelle — vor jedem Vertrauen lesen

| Chip | Erkennen | Schreiben | Beleg |
|---|---|---|---|
| Audio CX2198x | echte Docks | echte Docks | **[gemessen]** an zwei Docks über die Termux-Vorgänger |
| Bridge CY7C65210 | echte Docks | ein echtes Dock | **[gemessen]** |
| USB-Hubs HX3 x2 | echte Docks | nur simuliert | **[abgeleitet]**, noch nicht auf Hardware |
| USB-PD CCG4 | echte Docks | nur simuliert | **[abgeleitet]**, noch nicht auf Hardware |
| Display-Hub VMM2322 | keine Antwort über I2C | über I2C bisher nicht möglich | **[gemessen]** an zwei 40A9, negativ, siehe 3.6 |

Die **App spiegelt diese Tabelle**: Nur simuliert erprobte Schreibwege sind abgewählt und gekennzeichnet, und der Display-Hub hat einen eigenen Knopf, der erst erscheint, wenn alle Prüfungen aus Abschnitt 3.6 bestanden sind. Keine dieser Grenzen verschwindet hinter Werbesprache.

### 4.2 Zwei Fehler im Feldskript

Das Termux-Skript, aus dem dieses Projekt entstand (`updater.py`), meldet zwei *Erfolge* als *Fehler*:

1. **Audio:** Es schreibt "Audio fail", obwohl Register `0x22` schon das Ziel `04-0E-99` liest — also obwohl das Schreiben tatsächlich geklappt hat.
2. **CCG4:** Es wertet den HPI-Antwortcode `0x02` als Fehler, obwohl `0x02` der **Erfolgscode** des Chips ist (nicht `0x00`).

Ein Live-Lauf an einem zweiten Dock zeigt den ersten davon: ein "Audio fail", das der nächste Lauf als in Ordnung beweist, dann ein `usb1`-Aufräum-`AssertionError` beim Beenden (ein Python-Aufräumartefakt, kein Flash-Fehler) und `CCG4 current: True`. **Docktor verwendet die richtigen Erfolgscodes** und wiederholt darum keine der beiden Fehlmeldungen.

### 4.3 Ein Fehler in Docktors eigener erster Version

Version 0.1.0 setzte den I2C-Port nach einer Adresse ohne Antwort nie zurück (Falle 1 in Abschnitt 3.4). Die Display-Hub-Suche schaute einmal, blockierte den Port und hätte dann "keine Antwort" gemeldet, selbst wenn der Hub da ist. Der Simulator zeigte das nicht, weil er jeden Fehlschlag verzieh. Version 0.2.0 setzt den Port zurück, und der Simulator verhält sich jetzt wie die gemessene Bridge. Ein "keine Antwort" aus Version 0.1.0 sagt deshalb nichts darüber, ob der Hub erreichbar ist.

---

## 5. Universalität — was über dieses eine Dock hinaus trägt

Die einzelnen Bausteine sind **nicht** spezifisch für den 40A9; spezifisch sind die *Kombination* und der *Transportweg*.

| Baustein | Wiederverwendbar wo | Hinweis |
|---|---|---|
| CCG4- / CCGx-HPI-Flash | Viele Cypress/Infineon-USB-PD-Docks, nicht nur Lenovo | Dasselbe Modell treiben fwupds `ccgx`-Plugin und der Kernel-`ucsi_ccg` auf Dutzenden Geräten. |
| HX3-EEPROM-Aufbau | Wahrscheinlich andere HX3-Hubs | Nur an den beiden 40A9-Abbildern gesehen, an anderen Geräten nicht geprüft. |
| Synaptics-MST-Briefkasten | Andere Synaptics-MST-Hubs | fwupds `dell-dock` nutzt ihn bei Dell-Docks über USB/I2C (die neuere Familie hat andere Adressen), `synaptics-mst` eine nahe Verwandte über DisplayPort-AUX. |
| CX-Audio-HID-Patchen | Andere CX2198x-/CX-Audiomodule | fwupds `synaptics-cxaudio` deckt die Familie ab. |
| Cypress-Bridge-Moduswechsel (`0xEE`, `0xA6BC`) | Andere Geräte mit CY7C65210 | Die Kennung `0xA6BC` ist für diesen Chip von Dritten dokumentiert. Ob es Report `0xEE` außerhalb dieses Docks gibt, ist ungeprüft. |

Wer also ein **anderes Lenovo-Dock** hat (etwa das ThinkPad USB-C Dock Gen 2, USB-Kennung `17ef:a38f`, oder das Hybrid USB-C Dock, die `fwupd` bereits über sein Plugin `ccgx` unterstützt), kann den größten Teil der *Methode* hier anwenden, aber *Kennungen, Versionen und genaue Byte-Layouts* unterscheiden sich und müssen neu gemessen werden. Der Handy-seitige Transport (die Android-USB-Brücke und die WebUSB/WebHID-Schicht) enthält außer der Liste der USB-Kennungen nichts Dock-Spezifisches und sollte wiederverwendbar sein. Mit einem anderen Dock wurde das nicht probiert.

---

## 6. Neuheit — was hier wirklich neu ist

Ehrliche Abrechnung, weil "neu" schnell zu viel behauptet:

- **Nicht neu:** einen CCG4, einen HX3, einen CX-Audio-Codec oder einen Synaptics-MST-Hub zu flashen. Jedes Protokoll ist öffentlich (fwupd, Linux-Kernel, veröffentlichte Cypress/Infineon-Forschung). Gerade einen Synaptics-Hub über USB/I2C zu aktualisieren ist in fwupds Dell-Dock-Arbeit ausgetretenes Gelände.
- **Vermutlich neu, noch unbestätigt:** **alles zusammen am 40A9 Gen 1, über USB-OTG von einem Android-Handy ohne Root, ohne Terminal und ohne Höherrechtung.** Wir haben weder in `fwupd`, noch als Handy-App, noch in veröffentlichter Forschung etwas gefunden, das genau dieses Dock über genau diesen Transportweg abdeckt. `fwupd` selbst [läuft seit Oktober 2026 auf Android](https://phoronix.com/news/Fwupd-To-Android-Integration); mit diesem Dock haben wir es nicht ausprobiert, und für den Display-Hub des 40A9 fehlt dort ein Eintrag.
- **Konkret nützlicher Befund:** die zwei "Erfolg-als-Fehler"-Bugs im Feldskript (Abschnitt 4.2) und die zusammengeführte, byte-genaue Chip-Karte samt Update-Reihenfolge für den 40A9 an einem Ort.

Die ehrliche Ein-Zeilen-Fassung: *Die Bausteine waren bekannt; wir haben niemanden gefunden, der sie zu einem Updater ohne Terminal, nur mit dem Handy, für dieses Dock zusammengesetzt hat. Der Display-Hub antwortete an den zwei gemessenen Docks nicht, und die Schreibwege für USB-Hubs und USB-PD warten noch auf echte Hardware.*

---

## 7. Nachvollziehen

Du brauchst: das Handy, ein USB-C-Kabel, ein 40A9-Dock, über das du bestimmen darfst, und Lenovos Paket 3.7.04 (`usbcdkfw3704_2.exe`, hier nicht mitgeliefert — siehe Abschnitt 9).

### Mit der Android-App
1. `docktor-40a9.apk` aus dem neuesten Lauf unter **Actions** laden (GitHub-Anmeldung nötig) und installieren (Android fragt nach der Erlaubnis für unbekannte Apps).
2. Lenovos `usbcdkfw3704_2.exe` entpacken, die sieben Firmware-Dateien aufs Handy kopieren und in der App auswählen (einzeln oder als ZIP). `FWUpdate0099.exe` wird nur als Datei *gelesen*, nie ausgeführt.
3. Dock ans Netzteil, dann ans Handy. **Dock prüfen** — dieser Schritt schreibt nichts.
4. Veraltete Chips auswählen, aktualisieren, Dock nach Anweisung vom Strom trennen.

"Ohne Dock ausprobieren" zeigt den ganzen Ablauf an einem simulierten Dock.

### In Chrome
Der Ordner `web/` ist dieselbe Oberfläche als Webseite. Hubs, USB-PD und der Bridge-Flash laufen über WebUSB; Audio und der Wechsel in den Wartungsmodus sind HID und brauchen darum **WebHID**, das Chrome 158+ auf Android 17 voraussetzt. Die Seite muss über `https://` oder `localhost` kommen. Ob ein echtes Dock über WebHID antwortet, ist ungetestet.

### Die Protokoll-Aussagen ohne Hardware prüfen
```
npm test                                   # prüft die Logik jedes Chips gegen den Simulator
FIRMWARE_DIR=/pfad/zum/paket npm test      # zusätzlich mit den echten Lenovo-Dateien
tools/build-apk.sh                         # baut die APK nach build/
```
Der Simulator (`web/js/sim.js`) bildet das Dock auf der Ebene der USB-Transfers nach, sodass die Update-Reihenfolge, die Sicherungen, das Fortsetzen nach Abbruch und die Display-Hub-Suche ohne Risiko für ein Dock nachvollzogen und geprüft werden können.

---

## 8. Sicherungen

- Geschrieben werden nur Dateien, deren **SHA-256 zum Lenovo-Paket 3.7.04** passt.
- **Neuere Firmware wird nie überschrieben** (es gibt Docks mit CCG4 `1.3.45` und HX3 `1.17.7.183`).
- Alles Geschriebene wird **zurückgelesen**; der CCG4 prüft selbst; Bridge und Hubs werden vorher gesichert; der Display-Hub wird vor dem Löschen in eine Datei und in der App gesichert.
- Beim CCG4 wird nur der **nicht laufende** Firmware-Platz beschrieben — der laufende bleibt als Rückfall.
- Ein abgebrochenes Audio- oder Bridge-Update wird **erkannt und fortgesetzt**.

Trotzdem gilt: Ein Firmware-Update kann ein Gerät zerstören. Benutzung auf eigenes Risiko, und nur an Docks, über die du bestimmen darfst.

---

## 9. Keine Firmware im Repository

Lenovos Lizenzvereinbarung untersagt das Weiterverbreiten. Die `.gitignore` hält die Dateien draußen. Das Paket 3.7.04 musst du selbst bei Lenovo besorgen.

---

## 10. Dank & Lizenz

Protokollwissen stammt aus [**fwupd**](https://github.com/fwupd/fwupd) (den Plugins `synaptics-cxaudio`, `ccgx`, `ccgx-dmc`, `dell-dock`, `synaptics-mst` und `lenovo-dock`), dem Linux-Treiber `ucsi_ccg`, veröffentlichter Cypress-CY7C65210-Forschung, Lenovos eigenen Batch-Dateien und Binaries sowie eigenen Messungen an echten Docks.

Code unter MIT (siehe [LICENSE](LICENSE)); `linux-dp-hub/` unter LGPL-2.1-or-later, passend zu seiner fwupd-Herkunft. Kein Produkt von Lenovo. "ThinkPad" und "Lenovo" sind Marken von Lenovo; "Cypress", "Infineon", "Conexant", "Synaptics" der jeweiligen Eigentümer.

Wer darauf aufbaut, möge es zitieren — siehe [CITATION.cff](CITATION.cff).
