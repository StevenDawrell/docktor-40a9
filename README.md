# Docktor 40A9

**Updating the firmware of a Lenovo ThinkPad USB-C Dock (40A9) from an ordinary Android phone — no Windows, no `.exe`, no terminal.**

*[Deutsche Fassung: LIESMICH.md](LIESMICH.md)*

![Docktor shows the dock's chips as a circuit board; three of them are out of date (simulated dock)](docs/screenshot.png)

---

## Abstract

The Lenovo ThinkPad USB-C Dock Gen 1 (model **40A9**, codename *Duce*) ships its firmware only as a Windows installer that needs administrator rights and runs several `.exe` helpers. On a managed machine where group policy forbids elevation and `.exe` execution, that installer cannot run at all — and yet the dock's firmware still needs updating.

This project maps how five of the six updatable chips in the 40A9 are reached over plain USB control, bulk and HID transfers, and implements those transfers so that they can be driven from an unprivileged Android phone over USB-OTG — either through a small native app (a thin WebView shell around a USB bridge) or, where the browser allows it, through WebUSB + WebHID in Chrome. No part of Lenovo's Windows tool chain is required.

The repository documents the complete chip map, the wire protocol of each chip, the exact update order, the safety interlocks, and two concrete bugs we found in the field script this work grew out of. Firmware reads and writes for the audio and bridge chips have been exercised on real docks with the predecessor Termux scripts (audio on two, bridge on one); the USB-hub, USB-PD and display-hub write paths are, so far, **only verified against a simulator**. That boundary is stated on every claim and enforced in the app itself.

**Keywords:** Lenovo 40A9, ThinkPad USB-C Dock, Duce, firmware update, USB-OTG, WebUSB, WebHID, Cypress CY7C65210, Infineon/Cypress CCG4, USB-PD, Cypress HX3, Conexant CX2198x, Synaptics VMM2322 Leaf, MST hub, fwupd, no-terminal firmware flashing, Android.

---

## 1. Background — why this exists

Lenovo distributes `usbcdkfw3704_2.exe` (firmware package **3.7.04**, the last public release for this dock). It unpacks to a handful of per-chip updaters — `FWUpdate0099.exe` (audio), `ccg4_dock_fw_update.exe` (bridge, USB hubs and USB-PD) and `VmmUpdater.exe` (display hub) — all of them Windows programs. The updaters themselves do not ask for elevation (their manifests say `asInvoker`), but helpers in the same package do (`requireAdministrator`), and where policy blocks `.exe` files none of them starts.

In a locked-down fleet that path is closed. The only hardware the operator reliably controls is the phone in their pocket. The question this project answers is: **can the dock be updated from that phone, with the tools a standard user is actually allowed to run?**

For audio and bridge, scripts on a phone have already done it on real docks. For the rest the code exists and passes against a simulator. **The app itself has so far only read on real docks (two 40A9, versions of all chips except the display hub); it has not written to one yet.** This document is written so a competent engineer could reconstruct the result without access to the original chat logs or scripts.

---

## 2. The device under test

| Property | Value |
|---|---|
| Model | Lenovo ThinkPad USB-C Dock Gen 1, **40A9** |
| Codename | Duce / Duce G4 |
| Firmware package | 3.7.04 (last public; later 3.9.x exists but is not publicly downloadable) |
| Upstream port | USB-C to host |
| Downstream | 3x USB 3.0, 2x USB 2.0, GbE, 2x DisplayPort, VGA, 3.5 mm audio |

### Chip map

| Function | Chip | Version in 3.7.04 | USB identity / access |
|---|---|---|---|
| Audio codec | Conexant **CX2198x** | `04-0E-99` | `17ef:3063`, HID (interface 3) |
| Billboard / I2C bridge | Cypress **CY7C65210** | `0.1.0.23` | `17ef:3060` HID -> maintenance `04b4:5218` -> boot loader `04b4:00fa` |
| USB hubs (x2) | Cypress **HX3** | `1.14.7.183` | I2C behind the bridge, EEPROM at `0x51` on ports 0 and 1 |
| USB Power Delivery | Cypress/Infineon **CCG4** | `1.3.40` | I2C (HPI) behind the bridge, `0x08` on port 0 |
| Display (MST) hub | Synaptics **VMM2322** "Leaf" | `3.13.005` | DisplayPort AUX (Lenovo's path). No answer over I2C at `0x39`, see 3.6 |

---

## 3. Methods

The protocols were recovered in four ways, and each claim below is tagged by where it comes from: **[measured]** on a real dock, **[vendor]** from Lenovo's own batch files and binaries, **[fwupd]** from the open-source `fwupd` project and the Linux kernel, or **[inferred]** by reasoning across the others and still needing hardware confirmation.

### 3.1 Mode switching — getting into maintenance mode

The dock boots as a billboard device `17ef:3060`. A single HID **output report `0xEE`** re-enumerates it:

- `EE BC A6 B9 A8` -> **maintenance/bridge mode** `04b4:5218` **[measured]**
- `EE BC A6 B2 B9` -> **boot loader** `04b4:00fa` (signature `CYBL`) **[measured]**
- a 10-second power-cycle returns it to `17ef:3060` **[measured]**

In maintenance mode the Cypress bridge exposes a USB<->I2C tunnel, which is how the hubs and the USB-PD controller are reached.

### 3.2 Audio — Conexant CX2198x over HID **[measured]**

HID output report 4 (39 bytes: id, flags, length, big-endian address, <=32 data bytes) writes; input report 5 (35 bytes) via `GET_REPORT` reads. Flag bits: `0x20` EEPROM, `0x40` write, `0x10` address >= 64 KiB. Before writing, bit 7 at RAM `0x1000` is "parked" and cleared afterwards. The patch (an SREC stream extracted as a zlib blob from `FWUpdate0099.exe`) sets the signature byte at `0x14` (`0x50 = 'P'`) **last**, and the version at `0x22`, so an interrupted write is detectable and resumable.

### 3.3 Bridge boot loader — Cypress CY7C65210 **[measured]/[fwupd]**

Vendor requests `0xE2` connect / disconnect, `0xB2` read, `0xB3` write 128-byte rows in range `0x1800-0x8000`, `0xBA` validate. Firmware payload loads at `0x2200`, config at `0x1800`, additive checksum, `CYUS`/`CYACD` container. Version feature report `0xEF` (16 bytes) carries build, checksum and silicon id. The same `0xA6BC` "magic" appears in Cypress's own boot loader and is used by the open-source [cyusb-hack](https://github.com/tai/cyusb-hack/blob/master/cyusprog.py); the bridge firmware carries a checksum but, as far as we found, no signature.

### 3.4 USB-PD — CCG4 over the bridge's I2C (HPI) **[fwupd]/[inferred]**

I2C via the bridge uses vendor-out `0xC6` (write) / `0xC7` (read), `wValue = (addr | port<<7)<<8 | flags`, `wIndex = length`, payload over bulk, status over interrupt. The CCG4 HPI register model (mode `0x0000`, versions `0x0010`, enter-flash `0x000A` with signature `'P'`, row buffer `0x0200`, write-row `0x000C` with `'F'`, validate `0x000B`, response `0x007E` where **success is `0x02`, not `0x00`**) matches the Linux `ucsi_ccg` driver and fwupd's `fu-ccgx-hpi-device`. The chip is dual-image (FW1/FW2); **only the slot that is not currently running is written**, so a failed flash always leaves a bootable image. This path is reconstructed and **simulated only** — it has not yet run on a real dock.

**Three traps of the bridge's I2C port [measured]:**

1. A read that no chip answers ends empty with status `25 01 00`. After that the port stays dead until its pipes are cleared and it receives reset request `0xC9` for both directions. Any scan that skips this is blind after its first miss.
2. A write *with stop* to an address where no chip sits still reports success. Only a read, or a write without stop, shows whether a chip is there.
3. 32-byte reads timed out; 16 and 28 bytes worked.

### 3.5 USB hubs — HX3 EEPROM **[vendor]/[measured]**

64-byte pages at I2C `0x51` on ports 0 (tier 1) and 1 (tier 2); version is a little-endian u32 at `0x2C`, header `0x43591EB0`. The header page is written **last** so a partial write is caught. Reading was done on real docks with the predecessor scripts; writing is simulated only.

### 3.6 Display hub — Synaptics VMM2322 "Leaf" **[fwupd]/[inferred]**

Lenovo updates it over the DisplayPort AUX channel, which neither Android nor the browser exposes. We reconstruct a **second path over I2C at address `0x39`** (8-bit `0x72`) — the default in Lenovo's `VmmUpdater.exe` and in fwupd — using the mailbox protocol from fwupd's `dell-dock` (Panamera/WD19) and `synaptics-mst` plugins: mailbox at `0x200110`, trigger `0x2000FC`, data `0x200120`, board id `0x0213`. Lenovo's `ccg4_dock_fw_update.exe -g` raises GPIO lines 7, 5, 10, 6, 11 (vendor-out `0xDB`) before DisplayPort detection; we do the same when the hub is silent. **On the two 40A9 we measured, nobody answers there** (result below). The hub has a single firmware slot (no fallback), so the app decides on the phone, offline, whether writing may be offered at all. The button appears only if the hub answers, its board id is `0x0213`, two full reads are identical, the hub's own checksums match for the whole flash *and* for a partial range (which proves that offset and length mean what we think), the content is a valid 40A9 image older than `3.13.005`, Lenovo's file matches its SHA-256 and the backup is saved. After the button, the app repeats the identification, writes 32 bytes into the unused tail as a write test, and only then erases, programs and reads back; on failure it restores the backup. A broken-off write can be continued from the backup stored in the app.

**Result, measured on two real 40A9 docks with app 0.3.3: negative on both.** `0x39` refused every request on both I2C ports, in all eight combinations of lines 7, 10 and 11 and with both transfer styles, while the known EEPROM at `0x51` answered every time. A read scan of `0x08`-`0x77` found only chips we already knew. So the route fwupd uses on Dell docks probably does not exist on this model, and DisplayPort AUX remains (see `linux-dp-hub/`).

Limits of this result: two docks and one phone; the monitor showed no picture during the search, so a sleeping hub is not ruled out; the dock refuses lines 5 and 6; chips that refuse plain reads stay invisible at other addresses. Searches by versions up to 0.3.2 are invalid, because on Android a pipe reset restarted the USB packet toggles on the phone only and the bridge dropped later packets as repeats.

**The same picture from Windows.** On an Intel ThinkPad with standard user rights, Windows lists the dock completely over USB: five hub devices (`17ef:101f`, `1020`, `1021`, `1025`, `1026`), Ethernet (`17ef:3062`), audio (`17ef:3063`) and the billboard/bridge device (`17ef:3060`). No entry belongs to the display hub. That is expected, since it is not a USB device of its own, and it means that a tool which only talks USB (WebUSB, PowerShell) would depend on the same bridge as the phone, where `0x39` stayed silent. This was an inventory only: one notebook, dock in normal mode, no attempt to open a device or send anything.

**What is left is DisplayPort AUX through the graphics driver.** Lenovo's `VmmUpdater.exe` contains calls into the Intel, AMD and NVIDIA driver interfaces (`Igfxext`, `ADL_Display_NativeAUXChannel_Access`, NVAPI); we found no sign of a kernel driver of its own. Where policy blocks `.exe` files it cannot run. Whether standard rights would be enough for AUX access on a machine that may run it is untested. On a managed computer the proper way is to have IT run Lenovo's package; this project offers nothing to get around such a policy.

Two things cannot be judged beforehand: whether the **chip erase** works on this hub, and whether it **boots the new firmware**. Both show only when they happen. Everything goes into one log file that survives an app restart.

Full register-level detail is in **[docs/PROTOKOLL.md](docs/PROTOKOLL.md)**.

---

## 4. Results

### 4.1 Status matrix — read this before trusting anything

| Chip | Detect | Write | Evidence |
|---|---|---|---|
| Audio CX2198x | real docks | real docks | **[measured]** on two docks via the predecessor Termux scripts |
| Bridge CY7C65210 | real docks | one real dock | **[measured]** |
| USB hubs HX3 x2 | real docks | simulated only | **[inferred]**, not yet on hardware |
| USB-PD CCG4 | real docks | simulated only | **[inferred]**, not yet on hardware |
| Display hub VMM2322 | no answer over I2C | not possible over I2C so far | **[measured]** negative on two 40A9, see 3.6 |

The **app itself mirrors this table**: write paths that have only been simulated are deselected by default and labelled, and the display hub has its own button that stays hidden until every check in section 3.6 has passed. None of these boundaries is hidden behind marketing language.

### 4.2 Two bugs in the field script

The Termux script this project grew out of (`updater.py`) reports two *successes* as *failures*:

1. **Audio:** it prints "Audio fail" even when register `0x22` already reads the target `04-0E-99` — i.e. when the write in fact succeeded.
2. **CCG4:** it treats the HPI response code `0x02` as an error, when `0x02` is the chip's **success** code (not `0x00`).

A live run on a second dock shows the first one: an "Audio fail" that the next run proves was fine, followed by a `usb1` teardown `AssertionError` on exit (a Python cleanup artefact, not a flash failure) and `CCG4 current: True`. **Docktor uses the correct success codes**, and so does not repeat either misreport.

### 4.3 A bug in Docktor's own first version

Version 0.1.0 never reset the I2C port after an unanswered address (trap 1 in section 3.4). Its display-hub search looked once, blocked the port and would then have reported "no answer" even with the hub present. The simulator had not shown this because it forgave every miss. Version 0.2.0 resets the port, and the simulator now behaves like the measured bridge. A "no answer" from version 0.1.0 therefore says nothing about whether the hub can be reached.

---

## 5. Universality — what transfers beyond this one dock

The individual building blocks are **not** specific to the 40A9; what is specific is the *combination* and the *transport*.

| Building block | Reusable where | Note |
|---|---|---|
| CCG4 / CCGx HPI flash | Many Cypress/Infineon USB-PD docks, not just Lenovo | The same model `fwupd`'s `ccgx` plugin and the kernel's `ucsi_ccg` drive on dozens of devices. |
| HX3 EEPROM layout | Probably other HX3-based hubs | Seen only in the two 40A9 images; not checked on other devices. |
| Synaptics MST mailbox | Other Synaptics MST hubs | fwupd's `dell-dock` uses it over USB/I2C on Dell docks (the newer family has other addresses), `synaptics-mst` uses a close relative over DisplayPort AUX. |
| CX audio HID patching | Other CX2198x/CX audio modules | fwupd's `synaptics-cxaudio` covers the family. |
| Cypress bridge mode-switch (`0xEE`, `0xA6BC`) | Other CY7C65210 devices | The `0xA6BC` magic is documented for this chip by third parties. Whether report `0xEE` exists outside this dock is unchecked. |

So if you own a **different Lenovo dock** (e.g. the ThinkPad USB-C Dock Gen 2, USB id `17ef:a38f`, or the Hybrid USB-C Dock, which `fwupd` already supports through its `ccgx` plugin), most of the *method* here applies, but the *identities, versions and exact byte layouts* differ and must be re-measured. The phone-side transport (the Android USB bridge and the WebUSB/WebHID layer) contains nothing dock-specific apart from the list of USB ids and should be reusable. It has not been tried with another dock.

---

## 6. Novelty — what here is actually new

Honest accounting, because "new" is easy to overclaim:

- **Not new:** flashing a CCG4, an HX3, a CX audio codec, or a Synaptics MST hub. Each protocol is public (fwupd, the Linux kernel, and published Cypress/Infineon research). Updating a Synaptics hub over USB/I2C in particular is well-trodden ground in fwupd's Dell-dock work.
- **Plausibly new, still unconfirmed:** doing **all of them together on the 40A9 Gen 1, over USB-OTG from an unrooted Android phone, with no terminal and no elevation.** We could not find `fwupd`, a phone app, or published research that covers this specific dock over this specific transport. `fwupd` itself [runs on Android since October 2026](https://phoronix.com/news/Fwupd-To-Android-Integration); we have not tried it with this dock, and it has no entry for the 40A9's display hub.
- **Concretely useful finding:** the two success-as-failure bugs in the field script (section 4.2), and the consolidated, byte-level chip map and update order for the 40A9 in one place.

The honest one-line version: *the building blocks were known; we found nobody who had assembled them into a no-terminal, phone-only updater for this dock. The display hub did not answer on the two docks we measured, and the USB-hub and USB-PD write paths are still waiting on real hardware.*

---

## 7. Reproduction

You need: the phone, a USB-C cable, a 40A9 dock you are allowed to modify, and Lenovo's package 3.7.04 (`usbcdkfw3704_2.exe`, not redistributed here — see section 9).

### With the Android app
1. Download `docktor-40a9.apk` from the newest **Actions** run (GitHub login required) and install it (Android will ask to allow unknown apps).
2. Unpack Lenovo's `usbcdkfw3704_2.exe`, copy the seven firmware files onto the phone and select them in the app (individually or as a ZIP). `FWUpdate0099.exe` is only *read* as a file, never executed.
3. Dock to power, then to the phone. **Check the dock** — this step writes nothing.
4. Select out-of-date chips, update, unplug the dock when prompted.

"Try without a dock" runs the whole flow against a simulated dock.

### In Chrome
The `web/` folder is the same UI as a web page. Hubs, USB-PD and the bridge flash go over WebUSB; audio and the maintenance-mode switch are HID and therefore need **WebHID**, which requires Chrome 158+ on Android 17. It must be served over `https://` or `localhost`. Whether a real dock answers over WebHID is untested.

### Verifying the protocol claims without hardware
```
npm test                                   # runs every chip's logic against the simulator
FIRMWARE_DIR=/path/to/package npm test     # additionally parses the real Lenovo files
tools/build-apk.sh                         # builds the APK into build/
```
The simulator (`web/js/sim.js`) emulates the dock at the USB-transfer level, so the update order, the safety interlocks, the resume logic and the display-hub search can all be reproduced and inspected without risking a dock.

---

## 8. Safety interlocks

- Only files whose **SHA-256 matches Lenovo package 3.7.04** are ever written.
- **Newer firmware is never overwritten** (docks exist with CCG4 `1.3.45` and HX3 `1.17.7.183`).
- Everything written is **read back**; the CCG4 self-validates; bridge and hubs are backed up first; the display hub is backed up to a file and inside the app before the erase.
- On the CCG4, only the **non-running** firmware slot is written — the running one stays as a fallback.
- An interrupted audio or bridge update is **detected and resumed**.

A firmware update can still brick a device. Use at your own risk, and only on docks you are authorised to modify.

---

## 9. Firmware is **not** in this repository

Lenovo's license agreement forbids redistributing the firmware. The `.gitignore` keeps those files out. You must obtain package 3.7.04 from Lenovo yourself.

---

## 10. Credits & license

Protocol knowledge comes from [**fwupd**](https://github.com/fwupd/fwupd) (the `synaptics-cxaudio`, `ccgx`, `ccgx-dmc`, `dell-dock`, `synaptics-mst` and `lenovo-dock` plugins), the Linux kernel's `ucsi_ccg` driver, published Cypress CY7C65210 research, Lenovo's own batch files and binaries, and our own measurements on real docks.

Code is MIT (see [LICENSE](LICENSE)); `linux-dp-hub/` is LGPL-2.1-or-later, matching its fwupd origin. Not a Lenovo product. "ThinkPad" and "Lenovo" are trademarks of Lenovo; "Cypress", "Infineon", "Conexant", "Synaptics" of their respective owners.

If you build on this, please cite it — see [CITATION.cff](CITATION.cff).
