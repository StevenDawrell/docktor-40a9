#!/usr/bin/env python3
# SPDX-License-Identifier: LGPL-2.1-or-later
"""DP-Hub-Werkzeug fuer das Lenovo ThinkPad USB-C Dock Gen 1 (40A9, "Duce").

Spricht den Synaptics-MST-Hub ueber DisplayPort-AUX an (/dev/drm_dp_aux*).
Registerprotokoll nach dem fwupd-Plugin synaptics-mst. Nur Standardbibliothek.

  info                     nur lesen: Version, Chip, Board-ID
  backup  ORDNER           Flash zweimal lesen, vergleichen, speichern
  flash   FW BACKUP        3.13.005 schreiben (BACKUP muss zum Dock passen)
  restore BACKUP           ein eigenes Backup zurueckschreiben
"""
import argparse, glob, hashlib, json, os, signal, struct, subprocess, sys, time

FW_SHA256 = "6fc9827416aba7d03bd9be38aca76be4feb99a8a6af99dbab7cf77fc002a7913"
FW_VERSION = (3, 13, 5)
BOARD_ID = 0x0213
FLASH_SIZE = 0x10000
OUI = b"\x00\x90\xcc"

REG_OUI, REG_CHIP, REG_VER = 0x500, 0x507, 0x50A
RC_CAP, RC_CMD, RC_LEN, RC_OFFSET, RC_DATA = 0x4B0, 0x4B2, 0x4B8, 0x4BC, 0x4C0
ENABLE, DISABLE, CHECKSUM, ERASE = 0x01, 0x02, 0x11, 0x14
WR_EEPROM, WR_MEM, RD_EEPROM, RD_MEM = 0x20, 0x21, 0x30, 0x31
MEM_BOARD_ID, MEM_RESET = 0x170E, 0x2000FC
UNIT = 32


class HubError(Exception):
    pass


def say(kind, **kw):
    try:
        print(json.dumps({"type": kind, **kw}, ensure_ascii=False), flush=True)
    except (OSError, ValueError):
        pass  # Fenster weg: ein laufendes Schreiben darf daran nicht abbrechen


class Aux:
    def __init__(self, path):
        self.fd = os.open(path, os.O_RDWR)

    def close(self):
        os.close(self.fd)

    def _retry(self, fn):
        for n in range(8):
            try:
                return fn()
            except OSError as e:
                err = e
                time.sleep(0.02 * (n + 1))
        raise HubError(f"AUX-Zugriff fehlgeschlagen: {err}")

    def read(self, addr, n):
        d = self._retry(lambda: os.pread(self.fd, n, addr))
        if len(d) != n:
            raise HubError(f"AUX lieferte {len(d)} statt {n} Bytes")
        return d

    def write(self, addr, data):
        if self._retry(lambda: os.pwrite(self.fd, data, addr)) != len(data):
            raise HubError("AUX-Schreibzugriff unvollstaendig")


class Hub:
    settle = 5.0
    poll = 0.005

    def __init__(self, aux, name=""):
        self.aux, self.name = aux, name

    # --- Fernsteuerkanal (Remote Control) ---
    def cmd(self, code, offset=None, length=None, data=None):
        if data:
            self.aux.write(RC_DATA, data)
        if offset is not None:
            self.aux.write(RC_OFFSET, struct.pack("<I", offset))
            self.aux.write(RC_LEN, struct.pack("<I", length if length is not None else len(data)))
        self.aux.write(RC_CMD, bytes([code | 0x80]))
        end = time.monotonic() + 5
        while True:
            st, rc = self.aux.read(RC_CMD, 2)
            if not st & 0x80:
                break
            if time.monotonic() > end:
                raise HubError(f"Befehl 0x{code:02x}: Zeitueberschreitung")
            time.sleep(self.poll)
        if rc:
            raise HubError(f"Befehl 0x{code:02x}: Hub meldet Fehler {rc}")

    def enable(self):
        try:
            self.cmd(DISABLE)
        except HubError:
            pass
        self.cmd(ENABLE, 0, 5, b"PRIUS")

    def disable(self):
        try:
            self.cmd(DISABLE)
        except HubError:
            pass

    def _read(self, code, off, n):
        self.cmd(code, off, n)
        return self.aux.read(RC_DATA, n)

    def info(self):
        if self.aux.read(REG_OUI, 3) != OUI:
            raise HubError("kein Synaptics-Hub")
        if not self.aux.read(RC_CAP, 1)[0] & 0x04:
            raise HubError("Hub bietet keine Fernsteuerung an")
        chip = struct.unpack(">H", self.aux.read(REG_CHIP, 2))[0]
        ver = tuple(self.aux.read(REG_VER, 3))
        board = struct.unpack(">H", self._read(RD_MEM, MEM_BOARD_ID, 4)[:2])[0]
        return {"chip": f"VMM{chip:04x}", "chip_id": chip, "board_id": board,
                "version": "%d.%02d.%03d" % ver, "ver": ver,
                "is_40a9": board == BOARD_ID and 0x2000 <= chip < 0x4000}

    def dump(self, size=FLASH_SIZE, label="Lesen"):
        out = bytearray()
        while len(out) < size:
            out += self._read(RD_EEPROM, len(out), min(UNIT, size - len(out)))
            if len(out) % 2048 == 0:
                say("progress", label=label, percent=100 * len(out) // size)
        return bytes(out)

    def checksum(self, size):
        self.cmd(CHECKSUM, 0, size)
        return struct.unpack("<I", self.aux.read(RC_DATA, 4))[0]

    def write_image(self, img, label):
        """Loeschen, schreiben, per Pruefsumme UND Ruecklesen pruefen."""
        self.cmd(ERASE, 0, 2, b"\xff\xff")
        time.sleep(self.settle)
        for off in range(0, len(img), UNIT):
            part = img[off:off + UNIT]
            try:
                self.cmd(WR_EEPROM, off, len(part), part)
            except HubError:
                self.cmd(WR_EEPROM, off, len(part), part)
            if off % 2048 == 0:
                say("progress", label=label, percent=100 * off // len(img))
        if self.checksum(len(img)) != sum(img) & 0xFFFFFFFF:
            raise HubError("Pruefsumme stimmt nicht")
        if self.dump(len(img), "Kontrolllesen") != img:
            raise HubError("Ruecklesen stimmt nicht")

    def restart(self):
        try:
            self.cmd(WR_MEM, MEM_RESET, 4, b"\xf5\0\0\0")
        except HubError:
            pass  # der Hub startet neu, bevor er antwortet


def find_hubs(opener=Aux):
    hubs = []
    for dev in sorted(glob.glob("/dev/drm_dp_aux*")):
        base = os.path.basename(dev)
        try:
            with open(f"/sys/class/drm_dp_aux_dev/{base}/name") as f:
                name = f.read().strip()
        except OSError:
            name = ""
        if name == "DPMST":   # nachgelagerter Port, nicht der Hub selbst
            continue
        aux = None
        try:
            aux = opener(dev)
            if aux.read(REG_OUI, 3) == OUI:
                hubs.append(Hub(aux, f"{base} {name}".strip()))
                continue
        except (HubError, OSError):
            pass
        if aux:
            aux.close()
    return hubs


def pick_dock(recovery=False):
    """recovery: auch ein Hub mit leerer Board-ID (beschaedigter Flash) zaehlt."""
    if not glob.glob("/dev/drm_dp_aux*"):
        raise HubError("Keine DP-AUX-Schnittstelle gefunden (Kernel/Grafiktreiber?).")
    found = []
    for hub in find_hubs():
        try:
            hub.enable()
            i = hub.info()
        except HubError as e:
            say("log", text=f"{hub.name}: {e}")
            continue
        finally:
            hub.disable()
        say("hub", name=hub.name, **{k: v for k, v in i.items() if k != "ver"})
        blank = i["board_id"] in (0x0000, 0xFFFF) and 0x2000 <= i["chip_id"] < 0x4000
        if i["is_40a9"] or (recovery and blank):
            found.append((hub, i))
    if not found:
        raise HubError("Kein 40A9-Display-Hub gefunden. Monitor am Dock angeschlossen und an?")
    if len(found) > 1:
        raise HubError("Mehrere passende Docks. Bitte nur eines anschliessen.")
    return found[0]


def pause_fwupd():
    """fwupd spricht denselben Hub an. Nur bis zum naechsten Start anhalten."""
    try:
        r = subprocess.run(["systemctl", "stop", "fwupd.service"], capture_output=True, timeout=30)
        say("log", text="fwupd angehalten." if r.returncode == 0 else "fwupd lief nicht.")
    except (OSError, subprocess.TimeoutExpired):
        pass


def load_firmware(path):
    with open(path, "rb") as f:
        img = f.read()
    if hashlib.sha256(img).hexdigest() != FW_SHA256:
        raise HubError("Das ist nicht die Original-Datei leaf_firmware_duce_Ver3_13_005.eeprom.")
    return img


def check_backup(img):
    if len(img) != FLASH_SIZE:
        raise HubError("Backup hat nicht 65536 Bytes.")
    if img[:8] != b"\0\xff\xff\xff\xff\xff\xff\0" or img[0x10E:0x110] != struct.pack(">H", BOARD_ID):
        raise HubError("Backup sieht nicht nach 40A9-Display-Firmware aus.")
    return img


def do_backup(hub, info, folder):
    hub.enable()
    try:
        a, b = hub.dump(label="Backup 1/2"), hub.dump(label="Backup 2/2")
    finally:
        hub.disable()
    if a != b:
        raise HubError("Zwei Lesedurchgaenge sind verschieden. Kein Backup gespeichert.")
    check_backup(a)
    path = os.path.join(folder, f"dphub_{info['version']}_{hashlib.sha256(a).hexdigest()[:8]}.eeprom")
    with open(path, "wb") as f:
        f.write(a)
        f.flush()
        os.fsync(f.fileno())
    say("backup", path=path)
    return path


def program(hub, img, fallback):
    """Schreibt img. Bei Fehlern wird fallback geschrieben und NICHT neu gestartet."""
    for s in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
        signal.signal(s, signal.SIG_IGN)
    hub.enable()
    for image, label, tries in ((img, "Schreiben", 3), (fallback, "Backup zurueckschreiben", 3)):
        for n in range(1, tries + 1):
            try:
                hub.write_image(image, f"{label} (Versuch {n})")
            except HubError as e:
                say("log", text=f"{label}, Versuch {n}: {e}")
                continue
            if image is img:
                hub.restart()
                return
            hub.disable()
            raise HubError("Update fehlgeschlagen, das Backup ist aber wieder geprueft im Flash.")
    raise HubError("Weder Update noch Backup liessen sich schreiben. Dock NICHT vom Strom "
                   "oder Kabel trennen und sofort 'Wiederherstellen' versuchen.")


def main(argv=None):
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    s = p.add_subparsers(dest="action", required=True)
    s.add_parser("info")
    s.add_parser("backup").add_argument("folder")
    f = s.add_parser("flash")
    f.add_argument("firmware")
    f.add_argument("backup")
    f.add_argument("--force", action="store_true", help="auch bei gleicher oder neuerer Version")
    s.add_parser("restore").add_argument("backup")
    a = p.parse_args(argv)
    if a.action != "info":
        pause_fwupd()
    try:
        hub, info = pick_dock(recovery=a.action == "restore")
        if a.action == "backup":
            do_backup(hub, info, a.folder)
        elif a.action == "flash":
            fw = load_firmware(a.firmware)
            with open(a.backup, "rb") as fh:
                bak = check_backup(fh.read())
            if info["ver"] >= FW_VERSION and not a.force:
                say("done", text=f"Version {info['version']} ist schon aktuell. Nichts geschrieben.")
                return 0
            hub.enable()
            try:
                now = hub.dump(label="Backup abgleichen")
            finally:
                hub.disable()
            if now != bak:
                raise HubError("Das Backup passt nicht zu diesem Dock. Bitte zuerst neu sichern.")
            program(hub, fw, bak)
        elif a.action == "restore":
            with open(a.backup, "rb") as fh:
                bak = check_backup(fh.read())
            program(hub, bak, bak)
        if a.action in ("flash", "restore"):
            say("done", text="Geschrieben und geprueft. Jetzt Dock-Netzteil 10 Sekunden trennen, "
                             "wieder anschliessen und erneut 'Pruefen' druecken.")
        else:
            say("done", text="Fertig.")
        return 0
    except (HubError, OSError) as e:
        say("error", text=str(e))
        return 1


if __name__ == "__main__":
    sys.exit(main())
