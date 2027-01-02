import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import * as H from '../web/js/dphub.js';
import { same, sha256 } from '../web/js/firmware.js';

const now = async () => {};
import { Chip, image } from './hub-chip.js';
const old = H.fullImage(image([3, 12, 5])), file = image([3, 13, 5]);
const hubOf = async (chip) => (await H.find(chip, now)).hub;
const goal = await sha256(file), seen = (chip) => hubOf(chip).then((h) => H.inspect(h, undefined, undefined, goal));

test('finds the hub on either port, and only there', async () => {
  for (const port of [0, 1]) assert.equal((await H.find(new Chip(old, { port }), now)).hub.port, port);
  assert.equal(await H.find(new Chip(old, { port: 7 }), now), null);
  const ff = new Chip(old); ff.set(0x20010c, [255, 255, 255, 255]); assert.equal(await H.find(ff, now), null);
});
test('inspect reads the version and writes no flash', async () => {
  const c = new Chip(old), r = await H.inspect(await hubOf(c));
  assert.equal(r.state, 'old'); assert.equal(r.version, '3.12.005'); assert.ok(same(r.now, old) && same(c.flash, old)); assert.equal(c.erases, 0);
  assert.equal((await H.inspect(await hubOf(new Chip(old, { board: 0x254 })))).state, 'unknown');
});
const go = async (c, o = {}) => { let kept; await H.write(await hubOf(c), o.file || file, o.now || old, { secure: async (d) => { kept = d; }, goal, ...o }); return kept; };
test('update, with backup, write test and read-back', async () => {
  const c = new Chip(old), log = []; let erasesAtBackup;
  await go(c, { log: (x) => log.push(x), secure: async (d) => { erasesAtBackup = c.erases; assert.ok(same(d, old)); } });
  assert.ok(same(c.flash, H.fullImage(file))); assert.equal(erasesAtBackup, 0); assert.equal(c.erases, 1); assert.equal(c.on, false);
  assert.ok(log.some((x) => /Schreibtest: bestanden/.test(x)));
});
test('one bad write is repaired, lasting trouble puts the old firmware back', async () => {
  const a = new Chip(old); let n = 0; a.onWrite = () => { if (++n === 5) a.bad = 1; }; await go(a); assert.ok(same(a.flash, H.fullImage(file))); assert.equal(a.erases, 2);
  const b = new Chip(old); b.onWrite = (o) => { b.bad = b.erases > 0 && b.erases < 4 ? 1 : 0; }; await assert.rejects(go(b), (e) => e.intact && /wieder im Chip/.test(e.message)); assert.ok(same(b.flash, old));
  const c = new Chip(old); c.onWrite = () => { c.bad = c.erases ? 1 : 0; }; await assert.rejects(go(c), (e) => !e.intact && /NICHT vom Strom/.test(e.message)); assert.equal(c.erases, 6);
});
test('nothing is erased when the file, the backup, its storage or the write test is bad', async () => {
  for (const o of [{ file: new Uint8Array(100) }, { file: image([3, 13, 6]) }, { now: new Uint8Array(65536) }, { secure: async () => { throw new Error('voll'); } }]) { const c = new Chip(old); await assert.rejects(go(c, o)); assert.equal(c.erases, 0); assert.ok(same(c.flash, old)); }
  const c = new Chip(old, { bad: 1 }); await assert.rejects(go(c), /Schreibtest/); assert.equal(c.erases, 0); assert.ok(H.sameFirmware(c.flash, old));
});
test('a refused erase leaves the firmware alone', async () => {
  const c = new Chip(old, { noErase: true }); await assert.rejects(go(c), (e) => e.intact && /Löschen nicht/.test(e.message)); assert.ok(H.sameFirmware(c.flash, old));
});
test('a new version number with incomplete content is not called current', async () => {
  const half = H.fullImage(file); half.fill(255, 0x8000);
  assert.equal((await seen(new Chip(half))).state, 'unknown'); assert.equal((await seen(new Chip(H.fullImage(file)))).state, 'ok');
  assert.ok(H.torn(half, old, H.fullImage(file))); assert.ok(!H.torn(H.fullImage(image([3, 11, 1])), old, H.fullImage(file)));
});
test('a hub that ignores the offset when summing fails the partial check', async () => {
  const c = new Chip(old), run = c.run; c.run = function () { if ((this.get(0x200112, 1)[0] & 127) === 0x11) { this.set(0x200114, [0, 0, 0, 0]); } run.call(this); };
  const r = await seen(c); assert.equal(r.state, 'unknown'); assert.deepEqual(r.checks.filter((x) => !x.ok).map((x) => x.name), ['Prüfsumme Teilbereich']);
});
test('diagnose raises the lines only when needed and always drops them', async () => {
  const rig = (needLines, chip) => {
    const lines = {}, d = { vendorIn: async (req, g) => { assert.equal(req, 0xda); return Uint8Array.of(0, lines[g] || 0); }, vendorOut: async (req, g, v) => { assert.equal(req, 0xdb); lines[g] = v; } };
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
