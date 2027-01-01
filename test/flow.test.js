import { describe, it as test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { Flow } from '../web/js/flow.js';
import { SimTransport, demoFirmware } from '../web/js/sim.js';
import { identify, prepare, MANIFEST, same } from '../web/js/firmware.js';
import { DOCK, LOADER } from '../web/js/usb.js';
import { fullImage } from '../web/js/dphub.js';
import { Chip, image } from './hub-chip.js';

const fw = demoFirmware();
function rig(opts, f = fw) {
  const t = new SimTransport(f, opts), log = [], backups = {}; let cycles = 0;
  const ui = { status() {}, progress() {}, step() {}, writing() {}, log: (x) => log.push(x), backup: async (n, d) => { backups[n] = d; }, powerCycle: async () => { cycles++; t.powerCycle(); } };
  return { t, flow: new Flow(t, f, ui, async () => {}), log, backups, cycles: () => cycles };
}
const states = (r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v.state]));
const GOOD = { dphub: 'idle', audio: 'ok', bridge: 'ok', ccg4: 'ok', hx3t1: 'ok', hx3t2: 'ok' };
const all = (flow) => flow.plan().map((p) => p.id);

// Side by side, because the time goes into short waits, not work.
describe('flow', { concurrency: true }, () => {
test('current dock: nothing to do, nothing written', async () => {
  const { flow, t } = rig({});
  assert.deepEqual(states(await flow.check()), GOOD);
  assert.deepEqual(flow.plan(), []); assert.equal(t.writes.length, 0);
});
test('audio 04-0E-92 as on both field docks', async () => {
  const { flow, t } = rig({ audio: 'old' });
  await flow.check();
  assert.deepEqual(flow.plan(), [{ id: 'audio', untested: false }]);
  assert.deepEqual(states(await flow.update(['audio'])), GOOD);
  assert.ok(t.writes.every((w) => w === 'audio')); assert.equal(t.audioReg & 0x80, 0);
});
test('interrupted audio write is found and repaired', async () => {
  let left = 90; const r = rig({ audio: 'old', fault: (op) => { if (op === 'audio' && left-- === 0) throw new Error('NO_DEVICE'); } });
  await r.flow.check();
  await assert.rejects(r.flow.update(['audio']));
  assert.equal(r.t.audioMem[0x24], 0x99); // the version already looks new
  await r.flow.check();
  assert.equal(r.flow.results.audio.state, 'old');
  assert.deepEqual(states(await r.flow.update(['audio'])), GOOD);
});
test('everything old: full update, CCG4 second slot on the next round', async () => {
  const { flow, t, backups } = rig({ audio: 'old', bridge: 'old', hx3: 'old', ccg4: 'old' });
  await flow.check();
  assert.deepEqual(all(flow), ['audio', 'bridge', 'hx3t1', 'hx3t2', 'ccg4']);
  const r = await flow.update(all(flow));
  assert.equal(r.ccg4.version, '1.3.40'); assert.equal(r.ccg4.state, 'old'); assert.equal(r.ccg4.slot, 1);
  assert.deepEqual(states(await flow.update(['ccg4'])), GOOD);
  assert.ok(same(t.ee[0], fw.hx3[0]) && same(t.ee[1], fw.hx3[1]));
  assert.deepEqual(Object.keys(backups).sort(), ['bridge-flash-vorher.bin', 'hx3-tier1-vorher.bin', 'hx3-tier2-vorher.bin']);
});
test('newer firmware is never downgraded', async () => {
  const { flow, t } = rig({ hx3: 'newer', ccg4: 'newer' });
  const s = states(await flow.check());
  assert.equal(s.hx3t1, 'newer'); assert.equal(s.ccg4, 'newer');
  await flow.update(['hx3t1', 'hx3t2', 'ccg4']);
  assert.equal(t.writes.length, 0);
});
test('broken bridge flash can be resumed from the boot loader', async () => {
  let writes = 0; const r = rig({ bridge: 'old', fault: (op) => { if (op === 'bridge' && r.t.devices.has(LOADER) && ++writes === 418) throw new Error('NO_DEVICE'); } });
  await r.flow.check();
  await assert.rejects(r.flow.update(['bridge']));
  r.t.powerCycle(); assert.ok(r.t.devices.has(LOADER));
  await r.flow.check(); assert.deepEqual(all(r.flow), ['bridge']);
  assert.deepEqual(states(await r.flow.update(['bridge'])), GOOD);
});
test('failed CCG4 write keeps the running slot', async () => {
  let n = 0; const r = rig({ ccg4: 'old', fault: (op) => { if (op === 'i2c' && r.t.writes.length === 12 && n++ >= 0) throw new Error('NO_DEVICE'); } });
  await r.flow.check();
  await assert.rejects(r.flow.update(['ccg4']));
  r.t.powerCycle(); assert.equal(r.t.running, 2); assert.ok(r.t.valid[1]); assert.equal(r.t.valid[0], false);
});
test('a transient I2C stall is retried', async () => {
  let n = 0; const r = rig({ fault: (op) => { if (op === 'i2c' && ++n === 400) throw new Error('TIMEOUT'); } });
  assert.deepEqual(states(await r.flow.check()), GOOD);
});
test('unselected parts stay untouched', async () => {
  const r = rig({ audio: 'old', hx3: 'old' });
  await r.flow.check(); const s = states(await r.flow.update(['audio']));
  assert.equal(s.audio, 'ok'); assert.equal(s.hx3t1, 'old'); assert.ok(!r.t.writes.includes('hx3'));
});
test('an outdated display hub is shown but never offered for update', async () => {
  const { flow } = rig({});
  await flow.check(); flow.set('dphub', { state: 'old', version: '3.12.005' });
  assert.deepEqual(flow.plan(), []);
});
test('unknown files are rejected', async () => {
  const r = await identify([{ name: 'CCG4_FW1.cyacd', data: new Uint8Array(10) }, { name: 'foto.jpg', data: new Uint8Array(3) }]);
  assert.deepEqual(r, { found: {}, rejected: ['CCG4_FW1.cyacd'] });
});

const dir = process.env.FIRMWARE_DIR;
test('original Lenovo files: recognise, parse, full update', { skip: !(dir && existsSync(dir)) && 'FIRMWARE_DIR not set' }, async () => {
  const names = Object.values(MANIFEST).map((m) => m.source || m.name);
  const { found, rejected } = await identify(names.map((name) => ({ name, data: new Uint8Array(readFileSync(dir + '/' + name)) })));
  assert.equal(Object.keys(found).length, 7); assert.deepEqual(rejected, []);
  const real = prepare(found);
  assert.equal(real.audio.length, 96); assert.equal(real.audio.at(-1).data.at(-1), 0x50);
  const { flow } = rig({ audio: 'old', bridge: 'old', hx3: 'old', ccg4: 'old' }, real);
  await flow.check();
  assert.equal(all(flow).length, 5);
  await flow.update(all(flow));
  assert.deepEqual(states(await flow.update(['ccg4'])), GOOD);
});

test('display-hub search: no hub on 0x39, fall back and restore the lines', async () => {
  const a = rig({});
  await a.flow.searchDisplayHub();
  assert.equal(a.flow.results.dphub.state, 'offsite'); // nothing answered on 0x39 or the fallback scan
  assert.equal(a.t.gpio, 0); // GPIOs always put back
  const b = rig({ dphub: 'found' });
  await b.flow.searchDisplayHub();
  // 0x39 stays silent in the sim; the broad fallback still turns up the extra address.
  assert.equal(b.flow.results.dphub.state, 'unknown');
  assert.equal(b.t.gpio, 0);
});

test('display-hub search finds a hub that only answers with the lines up', async () => {
  // The first look ends unanswered and blocks the port. Without a reset the second look was blind.
  const hub = new Chip(fullImage(image([3, 12, 5]))), { flow, t, backups } = rig({ hub });
  await flow.check();
  const r = await flow.searchDisplayHub();
  assert.equal(r.state, 'old'); assert.equal(r.version, '3.12.005'); assert.equal(hub.erases, 0); assert.equal(t.gpio, 0);
  assert.ok(same(backups['display-hub-sicherung.bin'], hub.flash));
  assert.equal((await flow.check()).ccg4.state, 'ok'); // the other chips still answer afterwards
});
test('a hub that fails half way is reported, not thrown', async () => {
  const hub = new Chip(fullImage(image([3, 12, 5]))); hub.run = () => { throw new Error('NAK'); };
  const { flow } = rig({ hub });
  assert.equal((await flow.searchDisplayHub()).state, 'error'); assert.match(flow.results.dphub.why, /antwortet/);
});
test('a dock swapped between check and update is not written', async () => {
  const { flow, t } = rig({ audio: 'old', bridge: 'old' });
  await flow.check();
  t.audioMem[0x24] = 0xa0; await assert.rejects(flow.update(['audio']), /nichts geschrieben/);
  t.build = 24; await assert.rejects(flow.update(['bridge']), /nichts geschrieben/);
  assert.equal(t.writes.length, 0);
});
});
