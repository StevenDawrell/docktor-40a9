import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import * as H from '../web/js/dphub.js';
import { same } from '../web/js/firmware.js';

const now = async () => {};
function image(ver) {
  const u = Uint8Array.from({ length: 65386 }, (_, i) => (i * 13 + (i >> 7)) & 255);
  u.set([0, 255, 255, 255, 255, 255, 255, 0]); u[0x100] = 0x11; u.set([2, 0x13], 0x10e);
  u.set([0x90, 0xcc, 0x24, 0x53, 0x59, 0x4e, 0x41, 0, 0, 0x10, ...ver], 0x5e1);
  return u;
}
// Mailbox model after fwupd's dell-dock code. Flash can only clear bits, as the real one.
class Chip {
  constructor(flash, o = {}) { Object.assign(this, { port: 0, board: 0x0213, bad: 0, erases: 0, on: false, mem: new Map(), ptr: 0 }, o); this.flash = flash.slice(); this.set(0x20010c, [1, 0, 2, 0x12]); }
  set(a, b) { b.forEach((x, i) => this.mem.set(a + i, x)); }
  get(a, n) { return Uint8Array.from({ length: n }, (_, i) => this.mem.get(a + i) ?? 0); }
  async write(port, addr, b) {
    if (port !== this.port || addr !== 0x39) throw new Error('NAK');
    this.ptr = (b[0] | b[1] << 8 | b[2] << 16 | b[3] << 24) >>> 0;
    if (b.length > 4) { assert.equal(b.length % 4, 0); this.set(this.ptr, Array.from(b.slice(4))); if (this.ptr === 0x2000fc && b[4] === 0xf2) this.run(); }
  }
  async read(port, addr, n) { if (port !== this.port || addr !== 0x39) throw new Error('NAK'); assert.ok(n <= 32); return this.get(this.ptr, n); }
  run() {
    const m = this.get(0x200110, 12), v = new DataView(m.buffer), cmd = m[2] & 127, off = v.getUint32(4, true), len = v.getUint32(8, true), D = 0x200120;
    let rc = 0;
    if (cmd === 1) { this.on = String.fromCharCode(...this.get(D, 5)) === 'PRIUS'; rc = this.on ? 0 : 1; }
    else if (!this.on) rc = 4;
    else if (cmd === 2) this.on = false;
    else if (cmd === 0x31) this.set(D, off === 0x170e ? [this.board >> 8, this.board & 255, 0, 0] : [0, 0x33, 0x20, 0]);
    else if (cmd === 0x30) this.set(D, Array.from(this.flash.slice(off, off + len)));
    else if (cmd === 0x11) { let s = 0; for (const x of this.flash.slice(off, off + len)) s += x; this.set(D, [s & 255, s >> 8 & 255, s >> 16 & 255, s >>> 24]); }
    else if (cmd === 0x14) { assert.deepEqual(Array.from(this.get(D, 2)), [255, 255]); this.flash.fill(255); this.erases++; }
    else if (cmd === 0x20) { const d = this.get(D, len); d.forEach((x, i) => { this.flash[off + i] &= x; }); if (this.bad > 0) { this.bad--; this.flash[off] ^= 1; } }
    else rc = 2;
    this.set(0x200112, [cmd, rc]);
  }
}
const old = H.fullImage(image([3, 12, 5])), file = image([3, 13, 5]);
const hubOf = async (chip) => (await H.find(chip, now)).hub;
const saved = {}, backup = async (n, d) => { saved[n] = d; };

test('finds the hub on either port, and only there', async () => {
  for (const port of [0, 1]) assert.equal((await H.find(new Chip(old, { port }), now)).hub.port, port);
  assert.equal(await H.find(new Chip(old, { port: 7 }), now), null);
  const ff = new Chip(old); ff.set(0x20010c, [255, 255, 255, 255]); assert.equal(await H.find(ff, now), null);
});
test('inspect reads the version and writes no flash', async () => {
  const c = new Chip(old), r = await H.inspect(await hubOf(c));
  assert.equal(r.state, 'old'); assert.equal(r.version, '3.12.005'); assert.ok(same(r.now, old) && same(c.flash, old)); assert.equal(c.erases, 0);
  assert.equal((await H.inspect(await hubOf(new Chip(H.fullImage(file))))).state, 'ok');
  assert.equal((await H.inspect(await hubOf(new Chip(old, { board: 0x254 })))).state, 'unknown');
});
test('update, with backup and read-back', async () => {
  const c = new Chip(old), hub = await hubOf(c);
  await H.write(hub, file, old, () => {}, backup);
  assert.ok(same(c.flash, H.fullImage(file)) && same(saved['display-hub-vorher.bin'], old)); assert.equal(c.erases, 1); assert.equal(c.on, false);
});
test('one bad write is repaired, lasting trouble puts the old firmware back', async () => {
  const a = new Chip(old, { bad: 1 }); await H.write(await hubOf(a), file, old, () => {}, backup); assert.ok(same(a.flash, H.fullImage(file))); assert.equal(a.erases, 2);
  const b = new Chip(old, { bad: 3 * 2044 }); await assert.rejects(H.write(await hubOf(b), file, old, () => {}, backup), /wieder im Chip/); assert.ok(same(b.flash, old));
});
test('a foreign file or backup stops before the erase', async () => {
  const c = new Chip(old), hub = await hubOf(c);
  await assert.rejects(H.write(hub, new Uint8Array(100), old, () => {}, backup)); await assert.rejects(H.write(hub, file, new Uint8Array(65536), () => {}, backup));
  assert.equal(c.erases, 0);
});
test('diagnose raises the lines only when needed and always drops them', async () => {
  const rig = (needLines, chip) => {
    const lines = {}, d = { vendorOut: async (req, g, v) => { assert.equal(req, 0xdb); lines[g] = v; } };
    const up = () => [5, 6, 7, 10, 11].every((g) => lines[g] === 1);
    const gate = (f) => async (...a) => { if (needLines && !up()) throw new Error('NAK'); return f.apply(chip, a); };
    return { lines, d, bus: { read: gate(chip.read), write: gate(chip.write) } };
  };
  const a = rig(true, new Chip(old)), r = await H.diagnose(a.d, a.bus, { wait: now });
  assert.equal(r.version, '3.12.005'); assert.deepEqual(a.lines, { 5: 0, 6: 0, 7: 0, 10: 0, 11: 0 });
  const b = rig(false, new Chip(old, { port: 7 })); assert.equal((await H.diagnose(b.d, b.bus, { wait: now })).state, 'offsite'); assert.equal(b.lines[7], 0);
  const c = rig(true, new Chip(old)); await assert.rejects(H.diagnose(c.d, c.bus, { wait: now, use: async () => { throw new Error('x'); } })); assert.equal(c.lines[11], 0);
});
const real = (process.env.FIRMWARE_DIR || '') + '/leaf_firmware_duce_Ver3_13_005.eeprom';
test('original Lenovo file', { skip: !existsSync(real) && 'FIRMWARE_DIR not set' }, () => {
  const u = H.fullImage(new Uint8Array(readFileSync(real))); assert.ok(H.validImage(u)); assert.equal(H.dotted(H.imageVersion(u)), '3.13.005');
});
