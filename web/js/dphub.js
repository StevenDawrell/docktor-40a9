// Display hub (Synaptics MST, family "Leaf") over I2C behind the USB bridge.
//
// Where this comes from:
//   address 0x39 (0x72 with the R/W bit)   default in Lenovo's VmmUpdater.exe, and fwupd's dell-dock plugin
//   mailbox at 0x200110, trigger 0x2000fc  fwupd dell-dock (Dell WD19, family "Panamera"); Lenovo's tool
//                                          tells Leaf from Tesla by the same register 0x200114
//   command numbers, full chip erase       fwupd synaptics-mst, Tesla/Leaf path
//   GPIOs                                  disassembly of Lenovo's "ccg4_dock_fw_update.exe -g 1"
// That a Leaf hub in this dock answers here is an assumption until a real dock has shown it. So nothing is
// written before the hub has named itself and its own flash checksums agree with what was read.
import { same, sha256, MANIFEST } from './firmware.js';
import { sleep } from './usb.js';

export const HUB = 0x39, BOARD = 0x0213, SIZE = 0x10000, TARGET = [3, 13, 5], GOAL = MANIFEST.dphub.sha, FILE = 65386;
const MAILBOX = 0x200110, TRIGGER = 0x2000fc, DATA = 0x200120, BOOT = 0x20010c;
const C = { enable: 1, disable: 2, checksum: 0x11, erase: 0x14, writeFlash: 0x20, readFlash: 0x30, readMem: 0x31 };
const GPIOS = [7, 5, 10, 6, 11];
const CHIP_MEM = 0x1500, BOARD_MEM = 0x170e;
const le = (...v) => v.flatMap((x) => [x & 255, x >> 8 & 255, x >> 16 & 255, x >>> 24]);
const u32 = (b, o = 0) => (b[o] | b[o + 1] << 8 | b[o + 2] << 16 | b[o + 3] << 24) >>> 0;
const sum = (b) => { let s = 0; for (const x of b) s += x; return s >>> 0; };
const h2 = (b) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join(' ');
const blank = (b) => b.every((x) => x === 255);
// Behind the firmware, 0xff6a. Lenovo's file leaves these 32-byte blocks erased, so a test write harms nothing there.
export const SLOTS = [0xff80, 0xffa0, 0xffc0, 0xffe0];
const PATTERN = Uint8Array.from({ length: 32 }, (_, i) => [0x44, 0x4f, 0x43, 0x4b, 0xa5, 0x5a, 0x0f, 0xf0][i % 8] ^ i);
/** Equal up to the test blocks. */
export const sameFirmware = (a, b) => same(a.slice(0, SLOTS[0]), b.slice(0, SLOTS[0]));

/**
 * Lenovo's tool raises these lines before it looks for the hub and drops them afterwards. It tries all five and
 * ignores every refusal, so a dock need not have them all. A real 40A9 takes 7, 10 and 11 and refuses 5 and 6.
 * on: true, false, or a list of the lines to raise while the others go down. Returns those that were set.
 */
export async function setLines(d, on, log = () => {}, which = GPIOS) {
  const up = (g) => (Array.isArray(on) ? on.includes(g) : on);
  const level = async (g) => { try { const r = await d.vendorIn(0xda, g, 0, 2); return r[0] ? `Fehler ${r[0]}` : r[1]; } catch { return '?'; } };
  const set = [], notes = [];
  for (const g of which) {
    const before = await level(g);
    let ok = true;
    try { await d.vendorOut(0xdb, g, up(g) ? 1 : 0); set.push(g); } catch { ok = false; }
    notes.push(`${g}: ${ok ? `${before} -> ${await level(g)}` : `abgelehnt (Pegel ${before})`}`);
  }
  log(`Leitungen ${on === true ? 'setzen' : 'zurücknehmen'}: ${notes.join(', ')}`);
  return set;
}
/** The lines that are up now. Line 10 of a real 40A9 is up by itself, so "put back" does not mean "all down". */
export async function linesUp(d) {
  const up = [];
  for (const g of GPIOS) try { const r = await d.vendorIn(0xda, g, 0, 2); if (!r[0] && r[1]) up.push(g); } catch { /* not there */ }
  return up;
}

export class Hub {
  // stop: end the address write with a stop, or go straight on to the read
  constructor(bus, port, wait = sleep, stop = true) { this.bus = bus; this.port = port; this.sleep = wait; this.stop = stop; }
  async reg(addr, len) { await this.bus.write(this.port, HUB, le(addr), this.stop); return this.bus.read(this.port, HUB, len); }
  put(addr, bytes) { return this.bus.write(this.port, HUB, [...le(addr), ...bytes]); }
  // misses: how many failed polls in a row are tolerated. The hub may be deaf for a moment while it works.
  async command(cmd, offset = 0, length = 0, data = null, misses = 5) {
    await this.put(MAILBOX, [...le((cmd | 0x80) << 16, offset, length), ...(data ? [0, 0, 0, 0, ...data] : [])]);
    await this.put(TRIGGER, le(0xf2));
    for (let t = 0, missed = 0; t < 2000; t++) {
      let r;
      try { r = await this.reg(MAILBOX, 4); missed = 0; } catch (e) { if (++missed > misses) throw e; await this.sleep(50); continue; }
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
      for (let t = 1; ; t++) try { out.set(await this.fetch(C.readFlash, from + o, Math.min(32, len - o)), o); break; } catch (e) { if (t === 3) throw e; await this.sleep(50); }
      if (o % 1024 === 0) progress(o / len);
    }
    return out;
  }
  // The answer is always 4 bytes, whatever length was summed.
  async checksum(len, from = 0) { await this.command(C.checksum, from, len); return u32(await this.reg(DATA, 4)); }
  async program(at, data) {
    for (let t = 1; ; t++) try { return await this.command(C.writeFlash, at, data.length, data); } catch (e) { if (t === 3) throw e; await this.sleep(50); }
  }
  async alive() {
    for (let t = 0; t < 3; t++) try { await this.reg(BOOT, 4); return true; } catch { await this.sleep(1000); }
    return false;
  }
}

/** Looks at the hub's own address only. Sets a register pointer and reads, changes nothing in the hub. */
export async function find(bus, wait = sleep, log = () => {}) {
  for (const port of [0, 1]) for (const stop of [true, false]) {
    const hub = new Hub(bus, port, wait, stop), name = `Port ${port}${stop ? '' : ' ohne Stop'}`;
    try {
      const a = await hub.reg(BOOT, 4), b = await hub.reg(BOOT, 4);
      if (same(a, b) && !a.every((x) => x === 255) && !a.every((x) => x === 0)) return { hub, boot: a };
      log(`${name}: Antwort unbrauchbar, ${h2(a)} / ${h2(b)}`);
    } catch (e) { log(`${name}: ${e.message}`); }
  }
  return null;
}

/**
 * Nobody answered with all lines up. On a real 40A9 port 0 then failed differently than without the lines, so try the
 * lines one by one and together and write down every USB step. Stops with the lines as they were when the hub answered.
 * Never for a hub without complete firmware: lowering a line might reset it.
 */
async function examine(d, bus, lines, wait, log, progress) {
  let sound = true; // every exchange ended in a clear refusal while the known EEPROM answered
  const sets = lines.length > 3 ? [[], ...lines.map((g) => [g]), lines] : lines.reduce((all, g) => [...all, ...all.map((s) => [...s, g])], [[]]).sort((a, b) => a.length - b.length);
  for (const [i, on] of sets.entries()) {
    progress(i / sets.length);
    await setLines(d, on, () => {}, lines);
    await wait(3000);
    const name = on.length ? 'Leitung ' + on.join('+') : 'Alle Leitungen unten';
    for (const port of [0, 1]) {
      let eeprom = true;
      // Twice: with packet toggles out of step every second read got lost.
      for (let t = 0; t < 2; t++) try { await bus.read(port, 0x51, 1, 300); } catch { eeprom = false; }
      sound &&= eeprom;
      log(`${name}, Port ${port}: EEPROM 0x51 ${eeprom ? 'antwortet' : 'antwortet NICHT'}`);
      for (const stop of [true, false]) {
        const r = await bus.trace(port, HUB, le(BOOT), 4, stop); sound &&= r.refused;
        log(`${name}, Port ${port}, 0x39 ${stop ? 'mit' : 'ohne'} Stop: ${r.text}`);
      }
    }
    const hit = await find(bus, wait);
    if (hit) { log(`Display-Hub antwortet mit ${name}`); return { hit }; }
  }
  if (bus.trouble.size) log('Zurücksetzen der USB-Kanäle fehlgeschlagen: ' + [...bus.trouble].join('; '));
  log('Ergebnis der Untersuchung: ' + (sound ? 'EINDEUTIG, 0x39 lehnt in jeder Kombination ab, während das EEPROM 0x51 antwortet' : 'NICHT eindeutig, mindestens eine Messung war gestört'));
  return { hit: null, sound };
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

/**
 * Identify and read. Writes no flash. `checks` lists everything a later write depends on, `now` is the content read.
 * goal: SHA-256 the current firmware must have. The version alone is not enough: it sits near the start,
 * so a write that broke off later already shows the new number.
 */
export async function inspect(hub, progress = () => {}, log = () => {}, goal = GOAL) {
  const checks = [], t0 = Date.now();
  const check = (name, ok, detail = '') => { checks.push({ name, ok, detail }); log(`Prüfung ${name}: ${ok ? 'bestanden' : 'NICHT bestanden'}${detail ? ', ' + detail : ''}`); return ok; };
  await hub.enable();
  try {
    const c = await hub.fetch(C.readMem, CHIP_MEM, 4), b = await hub.fetch(C.readMem, BOARD_MEM, 4);
    const ids = { chipRaw: Array.from(c), board: b[0] << 8 | b[1], checks };
    log(`Chip-Speicher 0x1500: ${h2(c)}, 0x170e: ${h2(b)}`);
    check('Board-Kennung', ids.board === BOARD, `0x${ids.board.toString(16).padStart(4, '0')}, erwartet 0x0213`);
    const now = await hub.flash(0, SIZE, (f) => progress(f / 2));
    log(`Flash gelesen in ${Math.round((Date.now() - t0) / 1000)} s`);
    const again = await hub.flash(0, SIZE, (f) => progress(0.5 + f / 2));
    const off = now.findIndex((x, i) => x !== again[i]);
    check('Zweimal gleich gelesen', off < 0, off < 0 ? '' : `${now.filter((x, i) => x !== again[i]).length} Bytes verschieden, zuerst bei 0x${off.toString(16)}`);
    // Whole chip, then a part: only the second shows that offset and length mean what we think.
    for (const [name, from, len] of [['Prüfsumme gesamt', 0, SIZE], ['Prüfsumme Teilbereich', 0x4000, 0x2000]]) {
      const hubSum = await hub.checksum(len, from), ours = sum(now.slice(from, from + len));
      check(name, hubSum === ours, `Hub 0x${hubSum.toString(16)}, gelesen 0x${ours.toString(16)}`);
    }
    check('Inhalt ist 40A9-Display-Firmware', validImage(now), `Anfang ${h2(now.slice(0, 16))}, 0x100 ${h2(now.slice(0x100, 0x110))}, Ende ${h2(now.slice(SIZE - 16))}`);
    const v = imageVersion(now), version = v ? dotted(v) : undefined, sha = await sha256(now.slice(0, FILE));
    log(`Version im Flash: ${version || 'nicht lesbar'}, SHA-256 ${sha}`);
    const r = { version, sha, ...ids, now }, bad = checks.find((x) => !x.ok);
    if (bad) return { state: 'unknown', ...r, why: `${bad.name}: nicht bestanden.` };
    if (sha === goal) return { state: 'ok', ...r };
    const cmp = v[0] - TARGET[0] || v[1] - TARGET[1] || v[2] - TARGET[2];
    return cmp ? { state: cmp < 0 ? 'old' : 'newer', ...r } : { state: 'unknown', ...r, why: 'Die Versionsnummer ist aktuell, der Inhalt weicht aber von Lenovos Datei ab.' };
  } finally { await hub.disable(); }
}

/** Content left behind by a write that broke off: every block is erased or from one of the two images. */
export function torn(now, a, b) {
  for (let o = 0; o < SLOTS[0]; o += 32) {
    const x = now.slice(o, o + 32);
    if (!blank(x) && !same(x, a.slice(o, o + 32)) && !same(x, b.slice(o, o + 32))) return false;
  }
  return true;
}

/** Writes 32 bytes behind the firmware and reads everything back. Shows that writing works before the erase takes the only copy. */
export async function tryWrite(hub, now, log = () => {}, progress = () => {}) {
  const at = SLOTS.find((o) => blank(now.slice(o, o + 32)));
  if (at === undefined) {
    if (SLOTS.some((o) => same(now.slice(o, o + 32), PATTERN))) { log('Schreibtest: in früheren Läufen schon bestanden, kein freier Platz mehr'); return now; }
    throw Object.assign(new Error('Display-Hub: kein freier Platz für den Schreibtest. Die Firmware wurde nicht angefasst.'), { intact: true });
  }
  const want = now.slice(); want.set(PATTERN, at);
  await hub.program(at, PATTERN);
  const got = await hub.flash(0, SIZE, progress);
  if (same(got, want) && await hub.checksum(SIZE) === sum(want)) { log(`Schreibtest: bestanden bei 0x${at.toString(16)}, alles andere unverändert`); return want; }
  const off = got.findIndex((x, i) => x !== want[i]);
  log(`Schreibtest: NICHT bestanden, erste Abweichung 0x${off.toString(16)}, am Testplatz ${h2(got.slice(at, at + 32))}`);
  const intact = sameFirmware(got, now);
  throw Object.assign(new Error(intact ? 'Display-Hub: Der Schreibtest ist fehlgeschlagen. Die Firmware wurde nicht gelöscht und ist unverändert.'
    : 'Display-Hub: Der Schreibtest hat an der falschen Stelle geschrieben. Dock am Strom lassen und das Protokoll weitergeben.'), { intact });
}

async function program(hub, img, progress, log) {
  await hub.enable();
  const t0 = Date.now();
  // Length 2 as fwupd does for this family (synaptics-mst, 0xffff = whole chip). Its dell-dock plugin sends a
  // 4-byte sector number for other families. Registers are written in words, hence the padding.
  await hub.command(C.erase, 0, 2, [0xff, 0xff, 0, 0], 100);
  await hub.sleep(5000);
  const left = await hub.checksum(SIZE);
  if (left !== SIZE * 255) throw new Error(`Display-Hub: Nach dem Löschen nicht leer, Prüfsumme 0x${left.toString(16)}.`);
  log(`Gelöscht und leer nach ${Math.round((Date.now() - t0) / 1000)} s`);
  for (let o = 0; o < SIZE; o += 32) {
    const part = img.slice(o, o + 32);
    if (blank(part)) continue;
    await hub.program(o, part);
    if (o % 1024 === 0) progress(0.8 * o / SIZE);
  }
  log(`Geschrieben nach ${Math.round((Date.now() - t0) / 1000)} s`);
  const got = await hub.checksum(SIZE);
  if (got !== sum(img)) throw new Error(`Display-Hub: Prüfsumme 0x${got.toString(16)} statt 0x${sum(img).toString(16)}.`);
  if (!same(await hub.flash(0, SIZE, (f) => progress(0.8 + 0.2 * f)), img)) throw new Error('Display-Hub: Rückleseprüfung fehlgeschlagen.');
  log(`Prüfsumme 0x${got.toString(16)} und Rücklesen stimmen`);
}

async function unchanged(hub, before) {
  await hub.sleep(5000); // an erase may still be running
  try { return await hub.checksum(SIZE) === sum(before); } catch { return false; }
}

/**
 * now: the content inspect() returned. backup: what goes back if the update fails; the same as now, except when
 * repairing. secure(): must store the backup for good or throw. There is one firmware slot, so from the erase
 * until the end the chip has no complete firmware. Resolves only when the new firmware is verified.
 */
export async function write(hub, file, now, { backup = now, secure, progress = () => {}, log = () => {}, goal = GOAL }) {
  const img = fullImage(file), repair = backup !== now;
  if (!validImage(img) || await sha256(file) !== goal || !validImage(backup)) throw new Error('Display-Hub: Datei oder Sicherung passt nicht. Es wurde nichts geschrieben.');
  await secure(backup);
  await hub.enable();
  let before = null, erased = false;
  // The chip holds no usable firmware when repairing, so there is nothing to protect by a test.
  if (!repair) try { before = await tryWrite(hub, now, log, (f) => progress(0.1 * f)); } catch (e) { await hub.disable(); throw e; }
  for (const [data, what] of [[img, 'Update'], [backup, 'Sicherung zurückschreiben']]) {
    for (let t = 1; t <= 3; t++) {
      log(`${what}, Versuch ${t}`);
      try { await program(hub, data, (f) => progress(0.1 + 0.9 * f), log); } catch (e) {
        log(`${what}, Versuch ${t}: ${e.message}`);
        if (before && !erased && await unchanged(hub, before)) {
          await hub.disable();
          throw Object.assign(new Error('Display-Hub: Der Chip hat das Löschen nicht ausgeführt. Die bisherige Firmware ist unverändert.'), { intact: true });
        }
        erased = true;
        if (!await hub.alive()) throw new Error('Die Verbindung zum Display-Hub ist abgerissen. Das Netzteil am Dock lassen, USB-C-Kabel neu anstecken und noch einmal prüfen. Danach lässt sich das Update fortsetzen.');
        continue;
      }
      await hub.disable();
      if (data === img) { progress(1); return; }
      throw Object.assign(new Error('Display-Hub: Update fehlgeschlagen. Die vorherige Firmware steht geprüft wieder im Chip.'), { intact: true });
    }
  }
  throw new Error('Display-Hub: Weder Update noch Sicherung ließen sich schreiben. Dock NICHT vom Strom trennen und noch einmal prüfen.');
}

/**
 * The whole search in maintenance mode: d = opened bridge (04b4:5218), bus = i2c(d).
 * Calls use(hub, result) while the lines are still up, for an update. Drops the lines again, unless hold() says no:
 * nobody has shown what they do to the hub, and one without complete firmware must not be reset or lose power.
 */
export async function diagnose(d, bus, { log = () => {}, progress = () => {}, use = null, wait = sleep, goal = GOAL, hold = () => false } = {}) {
  const say = (r) => log('Display-Hub: ' + (r ? `Antwort auf Port ${r.hub.port}, Adresse 0x39, Status ${Array.from(r.boot, (x) => x.toString(16).padStart(2, '0')).join(' ')}` : 'keine Antwort auf 0x39'));
  log('Suche, ohne Leitungen zu ändern');
  const before = await linesUp(d);
  let lines = null, sound = false, hit = await find(bus, wait, log); say(hit);
  try {
    if (!hit) { lines = await setLines(d, true, log); await wait(5000); log('Suche mit gesetzten Leitungen, wie bei Lenovos Display-Update'); hit = await find(bus, wait, log); say(hit); }
    if (!hit && !lines.length) return { state: 'offsite', why: 'Das Dock hat keine der Leitungen für den Display-Hub angenommen. Ohne sie antwortet er nicht.' };
    if (!hit && bus.trace && !hold()) { log(`Genaue Untersuchung, Leitungen einzeln und zusammen. Von selbst oben: ${before.join(', ') || 'keine'}`); ({ hit, sound } = await examine(d, bus, lines, wait, log, progress)); if (hit) say(hit); }
    if (!hit && sound) return { state: 'offsite', why: 'Alle Messungen waren sauber, und auf der Adresse des Display-Hubs antwortet niemand. In diesem Zustand ist er über USB nicht erreichbar. Zeigte der Monitor dabei kein Bild, kann der Hub auch geschlafen haben.' };
    if (!hit) return { state: 'offsite', why: 'Der Display-Hub hat über USB nicht verwertbar geantwortet. Ein Monitor muss ein Bild zeigen: Fragt Android nach „Display spiegeln“, stimme zu.' };
    const r = await inspect(hit.hub, progress, log, goal);
    if (use) await use(hit.hub, r);
    return r;
  } catch (e) { e.answered = !!hit; throw e; } finally {
    if (hold()) log('Leitungen bleiben gesetzt, weil das Display-Update noch offen ist');
    else await setLines(d, before, log); // refusals are only logged; a power cycle resets the lines anyway
  }
}
