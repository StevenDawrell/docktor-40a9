#!/usr/bin/env python3
# SPDX-License-Identifier: LGPL-2.1-or-later
"""Fenster fuer dphub_core.py (GTK 3). Laeuft als normaler Benutzer, nur der Kern per pkexec."""
import json, os, shutil, subprocess, sys, threading
import gi
gi.require_version("Gtk", "3.0")
from gi.repository import GLib, Gtk

HERE = os.path.dirname(os.path.abspath(__file__))
CORE = os.path.join(HERE, "dphub_core.py")
FW = os.path.join(HERE, "leaf_firmware_duce_Ver3_13_005.eeprom")


class Win(Gtk.Window):
    def __init__(self):
        super().__init__(title="40A9 Display-Firmware")
        self.set_default_size(620, 460)
        self.set_border_width(16)
        self.busy, self.backup = False, None
        self.connect("delete-event", lambda *_: self.busy)  # waehrend des Schreibens nicht schliessen
        self.connect("destroy", Gtk.main_quit)
        box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=10)
        self.add(box)
        self.status = Gtk.Label(label="Dock mit Netzteil und eingeschaltetem Monitor verbinden, "
                                      "dann auf Prüfen klicken.", wrap=True, xalign=0)
        box.pack_start(self.status, False, False, 0)
        row = Gtk.Box(spacing=8, homogeneous=True)
        box.pack_start(row, False, False, 0)
        self.btn = {}
        for key, text, fn in (("info", "1. Prüfen", self.on_info), ("backup", "2. Backup", self.on_backup),
                              ("flash", "3. Update", self.on_flash), ("restore", "Wiederherstellen", self.on_restore)):
            b = self.btn[key] = Gtk.Button(label=text)
            b.connect("clicked", fn)
            row.pack_start(b, True, True, 0)
        self.bar = Gtk.ProgressBar(show_text=True)
        box.pack_start(self.bar, False, False, 0)
        self.log = Gtk.TextView(editable=False, monospace=True, wrap_mode=Gtk.WrapMode.WORD_CHAR)
        sc = Gtk.ScrolledWindow()
        sc.add(self.log)
        box.pack_start(sc, True, True, 0)
        self.refresh()

    def refresh(self):
        for k, b in self.btn.items():
            b.set_sensitive(not self.busy and (k != "flash" or bool(self.backup)))

    def put(self, text):
        buf = self.log.get_buffer()
        buf.insert(buf.get_end_iter(), text + "\n")

    def run(self, *args):
        self.busy = True
        self.refresh()
        self.status.set_text("Läuft. Kabel und Strom nicht trennen.")
        cmd = [sys.executable, "-I", CORE, *args]
        if os.geteuid() and shutil.which("pkexec"):
            cmd = ["pkexec", *cmd]

        def work():
            last = None
            try:
                p = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
                for line in p.stdout:
                    try:
                        m = json.loads(line)
                    except ValueError:
                        m = {"type": "log", "text": line.strip()}
                    if m["type"] in ("done", "error"):
                        last = m
                    GLib.idle_add(self.on_msg, m)
                p.wait()
            except OSError as e:
                last = {"type": "error", "text": str(e)}
            GLib.idle_add(self.on_end, last)
        threading.Thread(target=work, daemon=True).start()

    def on_msg(self, m):
        t = m["type"]
        if t == "progress":
            self.bar.set_fraction(m["percent"] / 100)
            self.bar.set_text(f"{m['label']}: {m['percent']} %")
        elif t == "hub":
            self.put(f"{m['name']}: {m['chip']}, Board 0x{m['board_id']:04x}, Version {m['version']}"
                     + ("  (40A9)" if m["is_40a9"] else "  (anderes Gerät)"))
        elif t == "backup":
            self.backup = m["path"]
            self.put("Backup: " + m["path"])
        else:
            self.put(m["text"])

    def on_end(self, last):
        self.busy = False
        self.bar.set_fraction(0)
        self.bar.set_text("")
        self.status.set_text(last["text"] if last else "Abgebrochen (keine Berechtigung?).")
        self.refresh()

    def ask(self, text):
        d = Gtk.MessageDialog(transient_for=self, modal=True, message_type=Gtk.MessageType.WARNING,
                              buttons=Gtk.ButtonsType.OK_CANCEL, text=text)
        ok = d.run() == Gtk.ResponseType.OK
        d.destroy()
        return ok

    def choose(self, title, action):
        d = Gtk.FileChooserDialog(title=title, transient_for=self, action=action)
        d.add_buttons("Abbrechen", Gtk.ResponseType.CANCEL, "Auswählen", Gtk.ResponseType.OK)
        path = d.get_filename() if d.run() == Gtk.ResponseType.OK else None
        d.destroy()
        return path

    def on_info(self, _):
        self.run("info")

    def on_backup(self, _):
        f = self.choose("Ordner auf einem USB-Stick (das Live-System vergisst alles)",
                        Gtk.FileChooserAction.SELECT_FOLDER)
        if f:
            self.run("backup", f)

    def on_flash(self, _):
        if self.ask("Display-Firmware 3.13.005 jetzt schreiben?\n\nDer Chip hat nur einen Speicherplatz. "
                    "Bis zum Ende weder Kabel noch Strom trennen. Laptop am Netzteil lassen."):
            self.run("flash", FW, self.backup)

    def on_restore(self, _):
        f = self.choose("Backup-Datei dieses Docks", Gtk.FileChooserAction.OPEN)
        if f and self.ask("Dieses Backup in das Dock schreiben?\n\n" + os.path.basename(f)):
            self.run("restore", f)


if __name__ == "__main__":
    w = Win()
    w.show_all()
    Gtk.main()
