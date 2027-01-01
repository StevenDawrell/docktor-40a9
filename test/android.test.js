// The JavaScript half of the APK bridge: raw control transfers must match what worked in Termux.
import test from 'node:test';
import assert from 'node:assert/strict';
import { AndroidTransport, AUDIO, DOCK, BRIDGE, LOADER } from '../web/js/usb.js';
import { Flow } from '../web/js/flow.js';
import { SimTransport, demoFirmware } from '../web/js/sim.js';
import { hex, unhex } from '../web/js/firmware.js';

test('full check and audio update through the native call format', async () => {
  globalThis.window = {};
  const fw = demoFirmware(), sim = new SimTransport(fw, { audio: 'old' }), dev = new Map(); let n = 0;
  const ids = [AUDIO, DOCK, BRIDGE, LOADER];
  const handle = async (op, a) => {
    if (op === 'list') return JSON.stringify(await sim.list());
    if (op === 'open') {
      const id = ids.find((x) => x[0] === a[0] && x[1] === a[1]), d = await sim.open(id); dev.set(++n, { d, claimed: new Set() });
      const interfaces = id === AUDIO ? [{ num: 3, cls: 3, eps: [] }] : id === DOCK ? [{ num: 0, cls: 17, eps: [] }, { num: 1, cls: 3, eps: [] }] : d.interfaces;
      return JSON.stringify({ handle: n, bcdDevice: 0, interfaces });
    }
    const { d, claimed } = dev.get(a[0]), hid = d.vid === 0x17ef && (d.pid === 0x3063 ? 3 : 1);
    if (op === 'close') return '';
    if (op === 'clear') { await d.clear(a[1]); return ''; }
    if (op === 'claim') { claimed.add(a[1]); return ''; }
    if (op === 'ctrlOut') {
      const [, type, req, val, idx, data] = a, b = unhex(data);
      if (type === 0x40) { await d.vendorOut(req, val, idx, req === 0xc6 || req === 0xc7 ? undefined : b); return ''; }
      assert.deepEqual([type, req, val >> 8, idx, val & 255], [0x21, 9, 2, hid, b[0]]); assert.ok(claimed.has(hid));
      assert.equal(b.length, d.pid === 0x3063 ? 39 : 5);
      await d.hidOut(b[0], b.slice(1)); return '';
    }
    if (op === 'ctrlIn') {
      const [, type, req, val, idx, len] = a;
      if (type === 0xc0) return hex(await d.vendorIn(req, val, idx, len));
      assert.deepEqual([type, req, idx], [0xa1, 1, hid]);
      if (d.pid === 0x3063) { assert.equal(val, 0x0105); return '05' + hex(await d.hidIn(5, len)); }
      assert.equal(val, 0x03ef); return hex(await d.hidIn(0xef, len, true));
    }
    if (op === 'bulkOut') { await d.bulkOut(a[1], unhex(a[2])); return ''; }
    if (op === 'bulkIn') return hex(await d.bulkIn(a[1], a[2]));
    throw new Error(op);
  };
  const t = new AndroidTransport({ call: (id, op, args) => handle(op, JSON.parse(args)).then((v) => window.__docktor(id, true, v), (e) => window.__docktor(id, false, e.message)) });
  const flow = new Flow(t, fw, { status() {}, progress() {}, step() {}, writing() {}, log() {}, journal: { load: async () => null }, backup: async () => {}, powerCycle: async () => sim.powerCycle() });
  await flow.check();
  assert.deepEqual(flow.plan().map((p) => p.id), ['audio']);
  const r = await flow.update(['audio']);
  for (const id of ['audio', 'bridge', 'hx3t1', 'hx3t2', 'ccg4']) assert.equal(r[id].state, 'ok', id);
});
