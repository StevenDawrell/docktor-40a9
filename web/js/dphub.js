// Display hub (Synaptics MST, family "Leaf") over I2C behind the USB bridge.
//
// Where this comes from:
//   address 0x39 (0x72 with the R/W bit)   default in Lenovo's VmmUpdater.exe, and fwupd's dell-dock plugin
//   mailbox at 0x200110, trigger 0x2000fc  fwupd dell-dock (Dell WD19, family "Panamera"); Lenovo's tool
//                                          tells Leaf from Tesla by the same register 0x200114
//   command numbers, full chip erase       fwupd synaptics-mst, Tesla/Leaf path
//   GPIOs                                  disassembly of Lenovo's "ccg4_dock_fw_update.exe -g 1"
// That a Leaf hub in this dock answers here is an assumption until a real dock has shown it. So nothing is
// written before the hub has named itself and its own flash checksum agrees with what was read.
import { same } from './firmware.js';
import { sleep } from './usb.js';

export const HUB = 0x39, BOARD = 0x0213, SIZE = 0x10000, TARGET = [3, 13, 5];
const MAILBOX = 0x200110, TRIGGER = 0x2000fc, DATA = 0x200120, BOOT = 0x20010c;
const C = { enable: 1, disable: 2, checksum: 0x11, erase: 0x14, writeFlash: 0x20, readFlash: 0x30, readMem: 0x31 };
const GPIOS = [7, 5, 10, 6, 11];
const CHIP_MEM = 0x1500, BOARD_MEM = 0x170e;
const le = (...v) => v.flatMap((x) => [x & 255, x >> 8 & 255, x >> 16 & 255, x >>> 24]);
const u32 = (b, o = 0) => (b[o] | b[o + 1] << 8 | b[o + 2] << 16 | b[o + 3] << 24) >>> 0;
const sum = (b) => { let s = 0; for (const x of b) s += x; return s >>> 0; };

/** Lenovo's tool raises these lines before it looks for the hub and drops them afterwards. */
export async function setLines(d, on) { for (const g of GPIOS) await d.vendorOut(0xdb, g, on ? 1 : 0); }

export class Hub {
  constructor(bus, port, wait = sleep) { this.bus = bus; this.port = port; this.sleep = wait; }
  async reg(addr, len) { await this.bus.write(this.port, HUB, le(addr)); return this.bus.read(this.port, HUB, len); }
  put(addr, bytes) { return this.bus.write(this.port, HUB, [...le(addr), ...bytes]); }
  async command(cmd, offset = 0, length = 0, data = null) {
    await this.put(MAILBOX, [...le((cmd | 0x80) << 16, offset, length), ...(data ? [0, 0, 0, 0, ...data] : [])]);
    await this.put(TRIGGER, le(0xf2));
    for (let t = 0; t < 1000; t++) {
      const r = await this.reg(MAILBOX, 4);
      if (!(r[2] & 0x80)) { if (r[3]) throw new Error(`Display-Hub: Befehl 0x${cmd.toString(16)} abgelehnt (Code ${r[3]}).`); return; }
      await this.sleep(2);
    }
    throw new Error(`Display-Hub: keine Antwort auf Befehl 0x${cmd.toString(16)}.`);
  }
  // Picked up in 16-byte pieces: longer I2C reads timed out on a real dock's bridge.
  async fetch(cmd, offset, length) {
    await this.command(cmd, offset, length);
    const out = new Uint8Array(length);
    for (let o = 0; o < length; o += 16) out.set(await this.reg(DATA + o, Math.min(16, length - o)), o);
    return out;
  }
  async enable() {
    try { await this.command(C.disable); } catch { /* was not enabled */ }
    await this.command(C.enable, 0, 5, [...new TextEncoder().encode('PRIUS'), 0, 0, 0]);
  }
  async disable() { try { await this.command(C.disable); } catch { /* nothing to undo */ } }
  async flash(from, len, progress = () => {}) {
    const out = new Uint8Array(len);
    for (let o = 0; o < len; o += 32) {
      out.set(await this.fetch(C.readFlash, from + o, Math.min(32, len - o)), o);
      if (o % 1024 === 0) progress(o / len);
    }
    return out;
  }
  // The answer is always 4 bytes, whatever length was summed.
  async checksum(len) { await this.command(C.checksum, 0, len); return u32(await this.reg(DATA, 4)); }
}

/** Looks at the hub's own address only. Sets a register pointer and reads, changes nothing in the hub. */
export async function find(bus, wait = sleep) {
  for (const port of [0, 1]) {
    const hub = new Hub(bus, port, wait);
    try {
      const a = await hub.reg(BOOT, 4), b = await hub.reg(BOOT, 4);
      if (same(a, b) && !a.every((x) => x === 255) && !a.every((x) => x === 0)) return { hub, boot: a };
    } catch { /* NAK: not on this port */ }
  }
  return null;
}

/** Version as stored in the image: behind the DisplayPort ID "90 CC 24 SYNA". */
export function imageVersion(img) {
  const tag = [0x90, 0xcc, 0x24, 0x53, 0x59, 0x4e, 0x41];
  for (let i = 0x400; i < 0x1000; i++) if (tag.every((x, k) => img[i + k] === x)) return Array.from(img.slice(i + 10, i + 13));
  return null;
}
export const dotted = (v) => `${v[0]}.${v[1]}.${String(v[2]).padStart(3, '0')}`;
export function validImage(img) {
  return img.length === SIZE && img[0] === 0 && img[1] === 255 && img[7] === 0 && (img[0x10e] << 8 | img[0x10f]) === BOARD && img[0x100] >> 4 === 1 && !!imageVersion(img);
}
/** Lenovo's file is a little shorter than the flash. The rest stays erased. */
export function fullImage(file) { const u = new Uint8Array(SIZE).fill(255); u.set(file); return u; }

/** Identify and read. Returns the flash content as backup. Writes no flash. */
export async function inspect(hub, progress = () => {}) {
  await hub.enable();
  try {
    const c = await hub.fetch(C.readMem, CHIP_MEM, 4), b = await hub.fetch(C.readMem, BOARD_MEM, 4);
    const ids = { chipRaw: Array.from(c), board: b[0] << 8 | b[1] };
    if (ids.board !== BOARD) return { state: 'unknown', ...ids, why: `Board-Kennung 0x${ids.board.toString(16)} statt 0x213.` };
    const now = await hub.flash(0, SIZE, (f) => progress(f / 2)), again = await hub.flash(0, SIZE, (f) => progress(0.5 + f / 2));
    if (!same(now, again)) return { state: 'unknown', ...ids, why: 'Zwei Lesedurchgänge sind verschieden.' };
    if (await hub.checksum(SIZE) !== sum(now)) return { state: 'unknown', ...ids, why: 'Die Prüfsumme des Hubs passt nicht zum Gelesenen.' };
    if (!validImage(now)) return { state: 'unknown', ...ids, now, why: 'Der Inhalt sieht nicht nach 40A9-Display-Firmware aus.' };
    const v = imageVersion(now), cmp = v[0] - TARGET[0] || v[1] - TARGET[1] || v[2] - TARGET[2];
    return { state: cmp < 0 ? 'old' : cmp ? 'newer' : 'ok', version: dotted(v), ...ids, now };
  } finally { await hub.disable(); }
}

async function program(hub, img, progress) {
  await hub.command(C.erase, 0, 4, [0xff, 0xff, 0, 0]);
  await hub.sleep(5000);
  for (let o = 0; o < SIZE; o += 32) {
    const part = img.slice(o, o + 32);
    if (part.every((x) => x === 255)) continue;
    try { await hub.command(C.writeFlash, o, 32, part); } catch { await hub.command(C.writeFlash, o, 32, part); }
    if (o % 1024 === 0) progress(0.8 * o / SIZE);
  }
  if (await hub.checksum(SIZE) !== sum(img)) throw new Error('Display-Hub: Prüfsumme stimmt nicht.');
  if (!same(await hub.flash(0, SIZE, (f) => progress(0.8 + 0.2 * f)), img)) throw new Error('Display-Hub: Rückleseprüfung fehlgeschlagen.');
}

/** now: the content inspect() returned. There is one firmware slot, so a failure puts `now` back. */
export async function write(hub, file, now, progress, backup, log = () => {}) {
  const img = fullImage(file);
  if (!validImage(img) || !validImage(now)) throw new Error('Display-Hub: Datei oder Sicherung passt nicht. Es wurde nichts geschrieben.');
  await backup('display-hub-vorher.bin', now);
  await hub.enable();
  for (const [data, what] of [[img, 'Update'], [now, 'Sicherung zurückschreiben']]) {
    for (let t = 1; t <= 3; t++) {
      try { await program(hub, data, progress); } catch (e) { log(`${what}, Versuch ${t}: ${e.message}`); continue; }
      await hub.disable();
      if (data === img) { progress(1); return; }
      throw new Error('Display-Hub: Update fehlgeschlagen. Die vorherige Firmware steht geprüft wieder im Chip.');
    }
  }
  throw new Error('Display-Hub: Weder Update noch Sicherung ließen sich schreiben. Dock NICHT vom Strom trennen und noch einmal versuchen.');
}

/**
 * The whole search in maintenance mode: d = opened bridge (04b4:5218), bus = i2c(d).
 * Calls use(hub, result) while the lines are still up, for a later update. Always drops the lines again.
 */
export async function diagnose(d, bus, { log = () => {}, progress = () => {}, use = null, wait = sleep } = {}) {
  const say = (r) => log('Display-Hub: ' + (r ? `Antwort auf Port ${r.hub.port}, Adresse 0x39, Status ${Array.from(r.boot, (x) => x.toString(16).padStart(2, '0')).join(' ')}` : 'keine Antwort auf 0x39'));
  let hit = await find(bus, wait);
  log('Leitungen im Ruhezustand'); say(hit);
  try {
    if (!hit) { await setLines(d, true); await wait(5000); hit = await find(bus, wait); log('Leitungen wie bei Lenovos Display-Update'); say(hit); }
    if (!hit) return { state: 'offsite', why: 'Der Display-Hub antwortet nicht über USB. Ist ein Monitor am Dock angeschlossen und an?' };
    const r = await inspect(hit.hub, progress);
    log(`Display-Hub: Chip ${r.chipRaw.map((x) => x.toString(16).padStart(2, '0')).join(' ')}, Board 0x${r.board.toString(16)}, ${r.version || r.why}`);
    if (use) await use(hit.hub, r);
    return r;
  } finally { try { await setLines(d, false); } catch { /* unplugged; the power cycle resets them */ } }
}
