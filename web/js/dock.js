// The dock's chips. Every function takes an opened device from usb.js or sim.js.
// Register numbers: Termux field logs, fwupd (synaptics-cxaudio, ccgx) and Linux ucsi_ccg.
import { hex, same, compare, ccgVersion, hx3Version, cyusConfigOk } from './firmware.js';
import { setLines, linesUp } from './dphub.js';
import { sleep } from './usb.js';

const chunks = (len, n) => Array.from({ length: Math.ceil(len / n) }, (_, i) => i * n);
const AUDIO_TARGET = [0x04, 0x0e, 0x99];
const dashed = (v) => hex(v).toUpperCase().match(/../g).join('-');

/* Audio codec, 17ef:3063 */
const EEPROM = 0x20, WRITE = 0x40;
const audioCmd = (flags, addr, len, data = []) => {
  const b = new Uint8Array(38);
  b[0] = flags | (addr >= 0x10000 ? 0x10 : 0); b[1] = len; b[2] = addr >> 8 & 255; b[3] = addr & 255; b.set(data, 4);
  return b;
};
export async function audioRead(d, addr, len, mem = EEPROM) {
  await d.hidOut(4, audioCmd(mem, addr, len));
  return (await d.hidIn(5, 35)).slice(0, len);
}
async function audioPut(d, addr, data, mem = EEPROM) {
  await d.hidOut(4, audioCmd(mem | WRITE, addr, data.length, data));
  if (mem !== EEPROM) return;
  for (let t = 0; ; t++) {
    if (same(await audioRead(d, addr, data.length), data)) return;
    if (t === 2) throw new Error('Audio: Rückleseprüfung bei 0x' + addr.toString(16) + ' fehlgeschlagen.');
    await sleep(5);
    await d.hidOut(4, audioCmd(mem | WRITE, addr, data.length, data));
  }
}
export async function audioCheck(d) {
  const ver = await audioRead(d, 0x22, 3), sig = (await audioRead(d, 0x14, 1))[0];
  const label = dashed(ver);
  if (ver[0] !== 4 || ver[1] !== 0x0e) return { state: 'unknown', version: label, why: 'Unbekannte Audio-Version, wird nicht angefasst.' };
  // The patch image clears the signature first and sets it last. Version alone
  // would call an interrupted update complete.
  if (sig !== 0x50) return { state: 'old', version: label + ', unvollständig' };
  const c = compare(Array.from(ver), AUDIO_TARGET);
  return { state: c < 0 ? 'old' : c ? 'newer' : 'ok', version: label };
}
export async function audioWrite(d, records, progress) {
  const reg = (await audioRead(d, 0x1000, 1, 0))[0];
  await audioPut(d, 0x1000, [reg | 0x80], 0);
  await sleep(20);
  try {
    for (let i = 0; i < records.length; i++) {
      for (const o of chunks(records[i].data.length, 32)) await audioPut(d, records[i].addr + o, records[i].data.slice(o, o + 32));
      progress((i + 1) / records.length);
    }
  } finally {
    await audioPut(d, 0x1000, [reg & 0x7f], 0);
  }
  const r = await audioCheck(d);
  if (r.state !== 'ok') throw new Error('Audio: nach dem Schreiben steht ' + r.version + ' im Chip.');
}

/* Billboard and bridge chip in normal mode, 17ef:3060 */
const CONNECT = [0xe2, 0xa6bc, 0xb1b0], DISCONNECT = [0xe2, 0xa6bc, 0xb9b0];
export async function bridgeCheck(d, fw) {
  const r = await d.hidIn(0xef, 16, true); // 00 01 00 00 | build u32 | firmware checksum u32 | silicon id u32
  if (r.length < 12 || r[0] !== 0 || r[1] !== 1) return { state: 'unknown', version: hex(r), why: 'Unbekannte Bridge-Antwort, wird nicht angefasst.' };
  const build = r[4] | r[5] << 8, version = `0.1.${r[2]}.${build}`;
  if (build > 23) return { state: 'newer', version };
  const ok = build === 23 && same(r.slice(8, 12), fw.sig) && await bridgeConfigOk(d);
  return { state: ok ? 'ok' : 'old', version: build === 23 && !ok ? version + ', beschädigt' : version };
}
export async function bridgeConfigOk(d) {
  await d.vendorOut(...CONNECT);
  try { return cyusConfigOk(await d.vendorIn(0xb5, 0, 0, 512)); } finally { await d.vendorOut(...DISCONNECT); }
}
export const enterBridge = (d) => modeReport(d, [0xbc, 0xa6, 0xb9, 0xa8]);
export const enterLoader = (d) => modeReport(d, [0xbc, 0xa6, 0xb2, 0xb9]);
async function modeReport(d, body) { try { await d.hidOut(0xee, body); } catch { /* the chip drops off the bus mid-transfer */ } }

/* Bridge chip in boot loader mode, 04b4:00fa */
export async function bridgeWrite(d, fw, progress, backup) {
  const read = async (from, len) => {
    const out = new Uint8Array(len);
    for (const o of chunks(len, 64)) out.set(await d.vendorIn(0xb2, 0, from + o, Math.min(64, len - o)), o);
    return out;
  };
  const write = async (to, data, a, b) => {
    for (const o of chunks(data.length, 128)) {
      await d.vendorOut(0xb3, 0, to + o, data.slice(o, o + 128));
      progress(a + (b - a) * (o / data.length));
    }
  };
  await d.vendorOut(...CONNECT);
  const before = await read(0x1800, 0x6800);
  await backup('bridge-flash-vorher.bin', before);
  const want = before.slice();
  want.set(fw.config, 0); want.set(fw.payload, 0x2200 - 0x1800);
  await write(0x2200, fw.payload, 0.1, 0.8);
  await write(0x1800, fw.config, 0.8, 0.9);
  if (!same(await read(0x1800, 0x6800), want)) throw new Error('Bridge: Rückleseprüfung fehlgeschlagen. Dock nicht stromlos machen, sondern noch einmal schreiben.');
  await d.vendorOut(0xba, 0, 0x1800);
  try { await d.vendorOut(...DISCONNECT); } catch { /* may already reset */ }
  progress(1);
}

/* I2C behind the bridge, 04b4:5218. Port 0 and 1 are two I2C masters.
   Measured on a real dock:
   - A read nobody answers ends empty with note 25 01 00. After that the port stays dead
     until its pipes are cleared and it gets reset command 0xC9.
   - A one-byte write with stop to an address where nobody is still reports success. Only a read,
     a longer write (a5 xx 00), with or without stop, tells whether a chip is there.
   - Notes: bit 0 error, bit 2 nobody answered the address; the second byte counts what was not sent.
   - 32-byte reads timed out, 16 and 28 bytes worked. */
export async function i2c(d) {
  const ep = {};
  for (const n of [0, 1]) {
    const i = d.interfaces.find((x) => x.num === n);
    const pick = (type, dir) => i?.eps.find((e) => e.type === type && (e.addr & 128) === dir)?.addr;
    ep[n] = { out: pick(2, 0), in: pick(2, 128), note: pick(3, 128) };
    if (!ep[n].out || !ep[n].in || !ep[n].note) throw new Error('USB-Bridge: Endpunkte fehlen.');
    await d.claim(n);
  }
  const note = async (n) => {
    let r;
    try { r = await d.bulkIn(ep[n].note, 3, 120); } catch { return; }
    if (r.length && r[0] & 31) throw new Error('I2C-Fehler ' + hex(r));
  };
  const wv = (n, addr, flag) => (addr & 127 | n << 7) << 8 | flag;
  // Same order as in the field script that worked: pipes, both resets, leftover notes.
  const trouble = new Set();
  const recover = async (n) => {
    try { await d.clear(n); } catch (e) { trouble.add(`Port ${n}: ${e.message}`); /* the reset alone may do */ }
    for (const mode of [0, 1]) try { await d.vendorOut(0xc9, n << 15 | mode, 0); } catch { /* gone or not supported */ }
    for (let i = 0; i < 4; i++) try { await d.bulkIn(ep[n].note, 3, 60); } catch { break; }
  };
  const guard = async (n, fn) => { try { return await fn(); } catch (e) { await recover(n); throw e; } };
  // An earlier run may have left a port in the error state.
  for (const n of [0, 1]) {
    let bad = false;
    for (const mode of [0, 1]) try { bad ||= !!((await d.vendorIn(0xc8, n << 15 | mode, 0, 3))[0] & 1); } catch { /* status is only a hint */ }
    if (bad) await recover(n);
  }
  // One write and one read, every step spelled out for the log. Never throws.
  const trace = async (n, addr, data, len, stop) => {
    const out = [], t = (t0) => ` (${Date.now() - t0} ms)`;
    const step = async (name, fn) => { const t0 = Date.now(); try { const r = await fn(); out.push(`${name} ${r instanceof Uint8Array ? hex(r) || 'leer' : 'ok'}${t(t0)}`); return true; } catch { out.push(`${name} Fehler${t(t0)}`); return false; } };
    const state = async () => { const s = []; for (const mode of [0, 1]) try { s.push(hex(await d.vendorIn(0xc8, n << 15 | mode, 0, 3))); } catch { s.push('?'); } out.push('Status ' + s.join('/')); };
    if (await step('Schreibbefehl', () => d.vendorOut(0xc6, wv(n, addr, stop ? 1 : 0), data.length))) await step('Daten', () => d.bulkOut(ep[n].out, Uint8Array.from(data)));
    let refused = false;
    await step('Meldung', async () => { const r = await d.bulkIn(ep[n].note, 3, 500); refused = !!(r[0] & 1); return r; }); await state();
    // After a refusal the port is dead, so a read would only cost time.
    if (!refused && await step('Lesebefehl', () => d.vendorOut(0xc7, wv(n, addr, 3), len))) await step('Antwort', () => d.bulkIn(ep[n].in, len, 1500));
    if (!refused) { await step('Meldung', () => d.bulkIn(ep[n].note, 3, 500)); await state(); }
    await recover(n);
    return { text: out.join(', '), refused };
  };
  return {
    trace, trouble,
    write: (n, addr, data, stop = true) => guard(n, async () => {
      await d.vendorOut(0xc6, wv(n, addr, stop ? 1 : 0), data.length);
      await d.bulkOut(ep[n].out, Uint8Array.from(data));
      await note(n);
    }),
    read: (n, addr, len, timeout = 1500) => guard(n, async () => {
      await d.vendorOut(0xc7, wv(n, addr, 3), len);
      const r = await d.bulkIn(ep[n].in, len, timeout);
      await note(n);
      if (r.length !== len) throw new Error('I2C: zu wenig Daten.');
      return r;
    }),
  };
}
// Reads stalled once in the field after a long session, so retry whole blocks.
async function retry(fn) { for (let t = 0; ; t++) try { return await fn(); } catch (e) { if (t === 3) throw e; await sleep(60); } }

/* Broad display-hub search. Reads one byte per address and writes nothing to unknown chips.
   A one-byte probe write is useless on this bridge: a real dock confirmed it for every address, with and without
   stop, and the open transfers then blocked the port. So chips that refuse a plain read, as CCG4 does, stay
   invisible. The EEPROM at 0x51 sits on both ports and proves that a pass can be trusted. */
const KNOWN = { 0x08: 'USB-PD (CCG4)', 0x51: 'USB-Hub-EEPROM (HX3)', 0x59: 'EEPROM-Kennseite (vermutet)' }, WITNESS = 0x51;
async function scanBus(bus, progress) {
  const found = {};
  for (const port of [0, 1]) {
    const hits = [], there = async (a) => { try { await bus.read(port, a, 1, 300); return true; } catch { return false; } };
    for (let a = 8; a < 0x78; a++) {
      progress((port + (a - 8) / 0x70) / 2);
      if (await there(a)) hits.push(a);
      if (a === 0x10 && !await there(WITNESS)) break; // dead port: no use in going on
    }
    found[port] = hits.includes(WITNESS) && hits.length < 20 && await there(WITNESS) ? hits : null;
  }
  return found;
}
export async function dphubScan(d, report, wait = sleep, progress = () => {}) {
  const bus = await i2c(d), before = await linesUp(d);
  const base = await scanBus(bus, (f) => progress(f / 2));
  report('Bus ohne gesetzte Leitungen: ' + describe(base));
  let raised = {};
  try {
    await setLines(d, true, report);
    await wait(5000);
    raised = await scanBus(bus, (f) => progress(0.5 + f / 2));
    report('Bus mit gesetzten Leitungen: ' + describe(raised));
  } finally {
    await setLines(d, before, report);
  }
  const news = [];
  for (const port of [0, 1]) {
    // Also report what answered without the lines: the hub may be there all the time.
    for (const a of new Set([...(base[port] || []), ...(raised[port] || [])])) if (!(a in KNOWN)) news.push(`Port ${port} 0x${a.toString(16)}`);
  }
  return { base, raised, news };
}
const describe = (f) => [0, 1].map((p) => `Port ${p}: ` + (f[p] ? f[p].map((a) => '0x' + a.toString(16) + (KNOWN[a] ? ` (${KNOWN[a]})` : '')).join(', ') : 'nicht verwertbar, das bekannte EEPROM 0x51 antwortet nicht verlässlich')).join(' | ');

/* HX3 hub EEPROMs. port 0 = tier 1, port 1 = tier 2, both at 0x51 */
const PAGE = 64;
export async function eepromRead(bus, port, from, len, progress = () => {}) {
  const out = new Uint8Array(len);
  for (const o of chunks(len, 256)) {
    await retry(async () => {
      const a = from + o, n = Math.min(256, len - o);
      await bus.write(port, 0x51, [a >> 8, a & 255]);
      await sleep(2);
      for (const p of chunks(n, 16)) out.set(await bus.read(port, 0x51, Math.min(16, n - p)), o + p);
    });
    progress((o + 256) / len);
  }
  return out;
}
export async function hx3Check(bus, port, image, progress) {
  const now = await eepromRead(bus, port, 0, image.length, progress), have = hx3Version(now), want = hx3Version(image);
  const version = have.join('.');
  if (same(now, image)) return { state: 'ok', version, now };
  if (now[0] !== 0x43 || now[1] !== 0x59) return { state: 'old', version: 'kein gültiger Inhalt', now };
  const c = compare(have, want);
  return { state: c > 0 ? 'newer' : 'old', version: c ? version : version + ', abweichender Inhalt', now };
}
export async function hx3Write(bus, port, image, now, progress, backup) {
  await backup(`hx3-tier${port + 1}-vorher.bin`, now);
  const dirty = chunks(image.length, PAGE).filter((o) => !same(now.slice(o, o + PAGE), image.slice(o, o + PAGE)));
  // Header page last: until then the hub sees the old header over new content,
  // and a repeat run still finds the difference.
  dirty.sort((a, b) => (a === 0) - (b === 0) || a - b);
  for (let i = 0; i < dirty.length; i++) {
    const o = dirty[i], page = image.slice(o, o + PAGE);
    await retry(async () => {
      await bus.write(port, 0x51, [o >> 8, o & 255, ...page]);
      await sleep(12);
      if (!same(await eepromRead(bus, port, o, page.length), page)) throw new Error('HX3: Seite 0x' + o.toString(16) + ' wurde nicht übernommen.');
    });
    progress((i + 1) / dirty.length);
  }
  if (!same(await eepromRead(bus, port, 0, image.length), image)) throw new Error('HX3: Endkontrolle fehlgeschlagen.');
}

/* CCG4 USB-PD controller, HPI at 0x08 on port 0 */
const HPI = 0x08, OK = 0x02, META = [0x1ff, 0x1fe];
function hpi(bus) {
  const write = (reg, data) => bus.write(0, HPI, [reg & 255, reg >> 8, ...data]);
  const read = async (reg, len) => { await bus.write(0, HPI, [reg & 255, reg >> 8], false); return bus.read(0, HPI, len); };
  const command = async (reg, data, wait, what) => {
    await write(reg, data);
    await sleep(wait);
    const end = Date.now() + 5000;
    let code;
    for (;;) {
      // The chip may not answer on the bus while it writes its flash: ask again until time is up.
      try {
        if ((await read(0x06, 1))[0] & 1) {
          code = (await read(0x7e, 2))[0];
          await write(0x06, [1]);
          if (!(code & 0x80)) break; // 0x80 and up are events, not the answer to this command
        }
      } catch (e) { if (Date.now() > end) throw e; }
      if (Date.now() > end) throw new Error('CCG4: keine Antwort auf ' + what + '.');
      await sleep(5);
    }
    // 0x02 is success. The Termux script treated every non-zero answer as an error.
    if (code !== OK) throw new Error(`CCG4: ${what} abgelehnt (Code 0x${code.toString(16)}).`);
  };
  return { write, read, command };
}
export async function ccgCheck(bus, wantId) {
  const h = hpi(bus);
  const mode = (await h.read(0, 1))[0] & 3, all = await h.read(0x10, 0x1c);
  const slots = [all.slice(8, 16), all.slice(16, 24)], want = ccgVersion(wantId);
  const versions = slots.map(ccgVersion), cmp = versions.map((v) => compare(v, want));
  const version = (versions[mode === 1 ? 0 : 1]).join('.');
  const info = { mode, slots: versions.map((v) => v.join('.')), version };
  if (cmp.some((c) => c > 0)) return { ...info, state: 'newer' };
  const stale = [0, 1].filter((i) => !same(slots[i], wantId));
  if (!stale.length) return { ...info, state: 'ok' };
  const foreign = slots.some((s) => s.some((x) => x) && (s[4] !== wantId[4] || s[5] !== wantId[5]));
  if (foreign) return { ...info, state: 'unknown', why: 'Andere CCG4-Variante, wird nicht angefasst.' };
  // Only the slot that is not running may be written. The running one keeps the
  // USB link alive and stays as a fallback.
  const slot = stale.find((i) => i !== mode - 1);
  if (mode === 0 || slot === undefined) return { ...info, state: 'unknown', why: 'Nur der laufende Firmware-Platz ist alt. Er wird zum Schutz nicht überschrieben.' };
  return { ...info, state: 'old', slot };
}
export async function ccgWrite(bus, rows, slot, progress) {
  const h = hpi(bus);
  const mode = (await h.read(0, 1))[0] & 3;
  if (mode === 0 || mode - 1 === slot) throw new Error('CCG4: Dieser Firmware-Platz läuft gerade.');
  await h.write(0x06, [1]);
  const put = async (row, data) => { await h.write(0x200, data); await h.command(0x0c, [0x46, 1, row & 255, row >> 8], 50, 'Zeile 0x' + row.toString(16)); };
  const meta = rows.find((r) => r.row === META[slot]), body = rows.filter((r) => r !== meta);
  if (!meta || rows.some((r) => r.row < 0x14) || body.some((r) => META.includes(r.row))) throw new Error('CCG4: Datei passt nicht zum Firmware-Platz.');
  await h.command(0x0a, [0x50], 50, 'Schreibmodus');
  // Invalid metadata first, real metadata last: a half-written slot never boots.
  await put(meta.row, new Uint8Array(256));
  for (let i = 0; i < body.length; i++) { await put(body[i].row, body[i].data); progress(i / rows.length); }
  await put(meta.row, meta.data);
  await h.command(0x0b, [slot + 1], 500, 'Prüfung');
  await h.write(0x0a, [0]); // leave flashing mode
  progress(1);
}
