import { describe, it as test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { Flow } from '../web/js/flow.js';
import { SimTransport, demoFirmware } from '../web/js/sim.js';
import { identify, prepare, MANIFEST, same, sha256 } from '../web/js/firmware.js';
import { DOCK, LOADER } from '../web/js/usb.js';
import { fullImage } from '../web/js/dphub.js';
import { Chip, image } from './hub-chip.js';

const fw = demoFirmware();
const leaf = image([3, 13, 5]), hubFw = { ...fw, dphub: leaf, dphubSha: await sha256(leaf) };
function rig(opts, f = fw) {
  const t = new SimTransport(f, opts), log = [], backups = {}; let cycles = 0;
  let kept;
  const ui = { journal: { load: async () => kept, save: async (j) => { kept = j; } }, status() {}, progress() {}, step() {}, writing() {}, log: (x) => log.push(x), backup: async (n, d) => { backups[n] = d; }, powerCycle: async () => { cycles++; t.powerCycle(); } };
  return { t, flow: new Flow(t, f, ui, async () => {}), log, backups, ui, journal: () => kept, cycles: () => cycles };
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
  assert.equal(Object.keys(found).length, 8); assert.deepEqual(rejected, []);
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
test('display-hub search goes on when the dock refuses some lines, as a real 40A9 did', async () => {
  const hub = new Chip(fullImage(image([3, 12, 5]))), a = rig({ hub, noLine: [7, 5] });
  await a.flow.check(); assert.equal((await a.flow.searchDisplayHub()).version, '3.12.005'); assert.equal(a.t.gpio, 0);
  assert.ok(a.log.some((x) => /7: abgelehnt.*10: 0 -> 1/.test(x)));
  const b = rig({ noLine: [7, 5, 10, 6, 11] }); await b.flow.check(); await b.flow.searchDisplayHub();
  assert.equal(b.flow.results.dphub.state, 'offsite'); assert.match(b.flow.results.dphub.why, /keine der Leitungen/); assert.ok(b.log.some((x) => /Bus mit gesetzten Leitungen/.test(x)));
});
test('broad search: only real answers count, a blocked port is called unusable, nothing is written to unknown chips', async () => {
  const a = rig({}), sent = []; await a.flow.check();
  const open = a.t.open.bind(a.t); a.t.open = async (id) => { const d = await open(id), out = d.vendorOut; d.vendorOut = (q, v, l) => { if (q === 0xc6) sent.push(v >> 8 & 127); return out(q, v, l); }; return d; };
  await a.flow.searchDisplayHub();
  assert.ok(a.log.some((x) => /^Bus ohne gesetzte Leitungen: Port 0: 0x51 [^,]*, 0x59 [^,]*\| Port 1: 0x51 [^,]*$/.test(x)), a.log.join('\n'));
  assert.equal(a.flow.results.dphub.state, 'offsite'); assert.deepEqual([...new Set(sent)], [0x39]);
  const b = rig({ blocks: true }); await b.flow.check(); await b.flow.searchDisplayHub();
  assert.ok(b.log.some((x) => /^Bus mit gesetzten Leitungen: Port 0: nicht verwertbar.*Port 1: 0x51/.test(x)));
  assert.ok(b.log.some((x) => /^Leitung 7, Port 0: EEPROM 0x51 antwortet NICHT/.test(x)) && b.log.some((x) => /^Leitung 7, Port 1, 0x39 mit Stop: .*Meldung a50400/.test(x)));
  assert.equal(b.t.gpio, 0); assert.equal((await b.flow.check()).ccg4.state, 'ok');
});
test('lines that are up by themselves end up as they were, and every combination is tried', async () => {
  const a = rig({ up: [10], noLine: [5, 6], blocks: true }); await a.flow.check(); await a.flow.searchDisplayHub();
  assert.deepEqual([...a.t.lines], [10]);
  for (const name of ['Alle Leitungen unten', 'Leitung 7', 'Leitung 10', 'Leitung 11', 'Leitung 7+10', 'Leitung 7+11', 'Leitung 10+11', 'Leitung 7+10+11']) assert.ok(a.log.some((x) => x.startsWith(name + ', Port 0')), name);
});
test('a silent hub with an open update is not examined: no line goes down', async () => {
  const hub = oldHub(), r = await search(hub); hub.onWrite = () => { hub.bad = hub.erases ? 1 : 0; };
  await assert.rejects(r.flow.writeDisplayHub(), /NICHT vom Strom/); hub.mute = () => true;
  const open = r.t.open.bind(r.t); let down = 0; r.t.open = async (id) => { const d = await open(id), out = d.vendorOut; d.vendorOut = (q, v, l) => { if (q === 0xdb && !l) down++; return out(q, v, l); }; return d; };
  await r.flow.searchDisplayHub(); assert.equal(r.flow.results.dphub.state, 'offsite'); assert.equal(down, 0); assert.equal(r.t.gpio, 1);
});
test('packet toggles: half a reset gives the scrambled field log of 0.3.2, a full one a clear verdict', async () => {
  const run = async (o) => { const r = rig({ noLine: [5, 6], up: [10], ...o }); await r.flow.check(); await r.flow.searchDisplayHub(); return r; };
  const a = await run({ halfClear: true });
  assert.ok(a.log.some((x) => /^Ergebnis der Untersuchung: NICHT eindeutig/.test(x)));
  assert.ok(a.log.some((x) => /0x39 mit Stop: Schreibbefehl ok .*Daten ok .*Meldung Fehler.*Lesebefehl Fehler/.test(x)));
  const b = await run({});
  assert.ok(b.log.some((x) => /^Ergebnis der Untersuchung: EINDEUTIG/.test(x))); assert.match(b.flow.results.dphub.why, /nicht erreichbar/);
  assert.ok(b.log.some((x) => /^Bus mit gesetzten Leitungen: Port 0: 0x51/.test(x)));
});
test('a search that breaks off without an answer does not claim one', async () => {
  const { flow, t } = rig({}); await flow.check(); let n = 0;
  t.fault = (op) => { if (op === 'i2c' && ++n === 1) throw new Error('weg'); };
  const open = t.open.bind(t); t.open = async (id) => { const d = await open(id); d.claim = async () => { throw new Error('weg'); }; return d; };
  await flow.searchDisplayHub(); assert.equal(flow.results.dphub.state, 'error'); assert.doesNotMatch(flow.results.dphub.why, /antwortet/);
});
test('a hub that fails half way is reported, not thrown', async () => {
  const hub = new Chip(fullImage(image([3, 12, 5]))); hub.run = () => { throw new Error('NAK'); };
  const { flow } = rig({ hub });
  assert.equal((await flow.searchDisplayHub()).state, 'error'); assert.match(flow.results.dphub.why, /antwortet/);
});
const oldHub = () => new Chip(fullImage(image([3, 12, 5])));
const search = async (hub, f = hubFw) => { const r = rig({ hub }, f); await r.flow.check(); await r.flow.searchDisplayHub(); return r; };
test('display hub: all checks pass, the button writes, the final look confirms', async () => {
  const hub = oldHub(), r = await search(hub);
  assert.equal(r.flow.results.dphub.unlock, 'update'); assert.equal(hub.erases, 0); assert.deepEqual(r.flow.plan(), []);
  let lines = 1; hub.onWrite = () => { lines &= r.t.gpio; };
  const end = await r.flow.writeDisplayHub();
  assert.equal(end.state, 'ok'); assert.equal(end.unlock, undefined); assert.ok(same(hub.flash, fullImage(leaf))); assert.equal(r.cycles(), 1); assert.equal(lines, 1);
  assert.equal(r.t.gpio, 0); assert.equal(r.journal().open, false); assert.ok(r.log.some((x) => /Endkontrolle.*: bestanden/.test(x)));
  await assert.rejects(r.flow.writeDisplayHub(), /nicht freigegeben/);
});
test('display hub: no unlock without the exact file, the backup, the right board or a fresh search', async () => {
  const locked = async (r) => { assert.equal(r.flow.results.dphub.unlock, undefined); await assert.rejects(r.flow.writeDisplayHub(), /nicht freigegeben/); };
  const a = await search(oldHub(), { ...hubFw, dphub: undefined }); await locked(a);
  a.flow.fw.dphub = leaf; await a.flow.judgeDisplayHub(); assert.equal(a.flow.results.dphub.unlock, 'update'); // file added later
  await a.flow.check(); await locked(a);
  await locked(await search(oldHub(), { ...hubFw, dphub: image([3, 13, 6]) }));
  await locked(await search(Object.assign(oldHub(), { board: 0x254 })));
  await locked(await search(new Chip(fullImage(leaf))));
  const b = rig({ hub: oldHub() }, hubFw); b.ui.backup = async () => { throw new Error('voll'); }; await b.flow.check(); await b.flow.searchDisplayHub(); await locked(b);
});
test('display hub: another hub than the one searched is not written', async () => {
  const hub = oldHub(), r = await search(hub); hub.flash[0x3000] ^= 1;
  await assert.rejects(r.flow.writeDisplayHub(), /nichts geschrieben/); assert.equal(hub.erases, 0); assert.equal(r.t.gpio, 0);
});
test('display hub: short silence while writing is survived', async () => {
  const hub = oldHub(), r = await search(hub); let n = 0, quiet = 0;
  hub.onWrite = () => { if (++n === 300) quiet = 3; }; hub.mute = () => quiet > 0 && quiet-- > 0;
  assert.equal((await r.flow.writeDisplayHub()).state, 'ok'); assert.equal(hub.erases, 1);
});
test('display hub: cable pulled while writing, then continued from the stored backup', async () => {
  for (const at of [3, 1000]) { // before and after the version number is in place
    const hub = oldHub(), r = await search(hub), devices = r.t.devices; let n = 0;
    hub.onWrite = () => { if (++n === at) r.t.devices = new Set(); };
    await assert.rejects(r.flow.writeDisplayHub(), /abgerissen/);
    assert.equal(r.journal().open, true); r.t.devices = devices; hub.onWrite = null; hub.board = at === 3 ? 0xffff : 0x0213;
    await r.flow.check(); assert.equal(r.flow.stuck, true);
    await r.flow.searchDisplayHub(); assert.equal(r.flow.results.dphub.unlock, 'repair');
    hub.onWrite = () => { hub.board = 0x0213; };
    assert.equal((await r.flow.writeDisplayHub()).state, 'ok'); assert.equal(r.journal().open, false); assert.ok(same(hub.flash, fullImage(leaf)));
  }
});
test('display hub: a failed or interrupted write test leaves nothing open', async () => {
  const a = oldHub(), r = await search(a); a.onWrite = () => { a.bad = 1; };
  await assert.rejects(r.flow.writeDisplayHub(), /Schreibtest/); assert.equal(a.erases, 0); assert.equal(r.journal().open, false);
  const b = oldHub(), q = await search(b), devices = q.t.devices; b.onWrite = () => { q.t.devices = new Set(); };
  await assert.rejects(q.flow.writeDisplayHub()); assert.equal(b.erases, 0); assert.equal(q.journal().open, true);
  q.t.devices = devices; b.onWrite = null; await q.flow.check(); assert.equal(q.flow.stuck, true);
  await q.flow.searchDisplayHub(); assert.equal(q.flow.stuck, false); assert.equal(q.journal().open, false); assert.equal(q.flow.results.dphub.unlock, 'update');
});
test('display hub: a second dock with the same old firmware does not take away the repair of the first', async () => {
  const a = oldHub(), r = await search(a), devices = r.t.devices; let n = 0;
  a.onWrite = () => { if (++n === 1000) r.t.devices = new Set(); };
  await assert.rejects(r.flow.writeDisplayHub(), /abgerissen/); r.t.devices = devices; a.onWrite = null;
  r.t.hub = oldHub(); await r.flow.check(); await r.flow.searchDisplayHub(); assert.equal(r.flow.results.dphub.unlock, 'update'); assert.equal(r.flow.stuck, false);
  r.t.hub = a; await r.flow.check(); await r.flow.searchDisplayHub(); assert.equal(r.flow.results.dphub.unlock, 'repair'); assert.equal(r.flow.stuck, true);
  assert.equal((await r.flow.writeDisplayHub()).state, 'ok'); assert.ok(same(a.flash, fullImage(leaf)));
});
test('display hub: update and restore both fail, the chance to continue stays', async () => {
  const hub = oldHub(), r = await search(hub); hub.onWrite = () => { hub.bad = hub.erases ? 1 : 0; };
  await assert.rejects(r.flow.writeDisplayHub(), /NICHT vom Strom/); assert.equal(r.journal().open, true); assert.equal(r.cycles(), 0);
  assert.equal(r.t.gpio, 1); await r.flow.searchDisplayHub(); assert.equal(r.t.gpio, 1); // the lines stay as they are
  hub.onWrite = null; hub.bad = 0; assert.equal((await r.flow.writeDisplayHub()).state, 'ok'); assert.equal(r.t.gpio, 0);
});
test('a dock swapped between check and update is not written', async () => {
  const { flow, t } = rig({ audio: 'old', bridge: 'old' });
  await flow.check();
  t.audioMem[0x24] = 0xa0; await assert.rejects(flow.update(['audio']), /nichts geschrieben/);
  t.build = 24; await assert.rejects(flow.update(['bridge']), /nichts geschrieben/);
  assert.equal(t.writes.length, 0);
});
});
