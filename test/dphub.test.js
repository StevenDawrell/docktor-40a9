import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import * as H from '../web/js/dphub.js';
import { same } from '../web/js/firmware.js';

const now = async () => {};
import { Chip, image } from './hub-chip.js';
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
