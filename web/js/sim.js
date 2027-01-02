// A simulated dock at USB transfer level. Used by the tests and by the demo mode.
import { AUDIO, DOCK, BRIDGE, LOADER } from './usb.js';
import { unhex } from './firmware.js';

const stall = (m) => { throw new Error('STALL ' + m); };
const put32 = (u, o, v) => new DataView(u.buffer, u.byteOffset).setUint32(o, v >>> 0, true);
const sum = (u) => { let s = 0; const v = new DataView(u.buffer, u.byteOffset, u.byteLength); for (let i = 0; i + 4 <= u.length; i += 4) s = (s + v.getUint32(i, true)) >>> 0; return s; };

// Made-up firmware with valid structure, so the demo needs no Lenovo files.
export function demoFirmware() {
  const fill = (n, k) => Uint8Array.from({ length: n }, (_, i) => (i * 7 + k + (i >> 8)) & 255);
  const hx = (n, k, ver) => { const d = fill(n, k); d.set([0x43, 0x59, 0x1e, 0xb0]); d.set(ver, 0x2c); return d; };
  const ccgId = unhex('8b0103106b642813');
  const ccg = [0x14, 0x100].map((start, s) => {
    const rows = Array.from({ length: 24 }, (_, i) => ({ row: start + i, data: fill(256, i + s) }));
    rows[0].data.set(ccgId, 224);
    rows.push({ row: [0x1ff, 0x1fe][s], data: fill(256, 99) });
    return rows;
  });
  const payload = fill(4096, 3), config = new Uint8Array(0xa00), sig = new Uint8Array(4);
  config.set([0x43, 0x59, 0x55, 0x53]); config.set(fill(300, 9), 12); put32(config, 8, sum(config.subarray(12, 512))); put32(sig, 0, sum(payload));
  const audio = [{ addr: 0x14, data: Uint8Array.of(0) }, { addr: 0x22, data: Uint8Array.of(4, 0x0e, 0x99, 0) }];
  for (let i = 0; i < 60; i++) audio.push({ addr: 0x100 + i * 28, data: fill(28, i) });
  audio.push({ addr: 0x14, data: Uint8Array.of(0x50) });
  return { audio, hx3: [hx(10656, 1, [0xb7, 7, 0x0e, 1]), hx(10260, 5, [0xb7, 7, 0x0a, 0])], ccg, ccgId, bridge: { payload, config, sig } };
}

export class SimTransport {
  kind = 'sim';
  // opts: audio, bridge, hx3, ccg4 = 'ok' | 'old' | 'newer'; fault(op) may throw
  constructor(fw, opts = {}) {
    this.fw = fw; this.fault = opts.fault || (() => {}); this.delay = opts.delay || 0;
    this.audioMem = new Uint8Array(0x1000); this.audioReg = 1; this.audioSel = null;
    for (const r of fw.audio) this.audioMem.set(r.data, r.addr);
    if (opts.audio === 'old') { this.audioMem[0x24] = 0x92; this.audioMem[0x200] ^= 255; }
    this.ee = fw.hx3.map((d) => d.slice());
    if (opts.hx3 === 'old') for (const d of this.ee) { d[0x2e - 0] = 0; d[0x2d] = 1; d[0x2f] = 0; d[5000] ^= 255; d[70] ^= 255; }
    if (opts.hx3 === 'newer') for (const d of this.ee) { d[0x2e] = 0x30; d[900] ^= 1; }
    this.flash = new Uint8Array(0x8000); this.flash.set(fw.bridge.config, 0x1800); this.flash.set(fw.bridge.payload, 0x2200);
    this.sig = fw.bridge.sig.slice(); this.build = 23;
    if (opts.bridge === 'old') { this.build = 21; this.sig[0] ^= 1; this.flash[0x2300] ^= 255; }
    const id = (patch) => { const b = fw.ccgId.slice(); b[6] = patch; return b; };
    const p = { old: 0x22, newer: 0x2d }[opts.ccg4] ?? 0x28;
    this.slots = [id(p), id(p)]; this.valid = [true, true]; this.running = 2; this.rows = new Map();
    this.hpi = { buf: new Uint8Array(256), intr: 0, resp: 0, flashing: false };
    this.devices = new Set([AUDIO, DOCK]); this.notes = [[], []]; this.dead = [0, 0]; this.writes = []; this.up = opts.up || []; this.lines = new Set(this.up); this.hubAddr = opts.dphub === 'found'; this.hub = opts.hub; this.blocks = opts.blocks;
    // USB packet toggles per port, [phone, bridge]. halfClear: clear() restarts only the phone's side, as app 0.3.2 did.
    this.halfClear = opts.halfClear; this.togOut = [[0, 0], [0, 0]]; this.togIn = [[0, 0], [0, 0]]; this.waiting = [false, false];
    this.noLine = opts.noLine; // lines the dock refuses
  }
  // 1 while a line is raised that is not up by itself
  get gpio() { return [...this.lines].some((g) => !this.up.includes(g)) ? 1 : 0; }
  #tick(op) { this.fault(op); return new Promise((r) => (this.delay ? setTimeout(r, this.delay) : queueMicrotask(r))); }
  mode(id) { this.devices = new Set([AUDIO, id]); }
  powerCycle() {
    this.notes = [[], []]; this.dead = [0, 0]; this.lines = new Set(this.up);
    if (this.devices.has(LOADER) && sum(this.flash.subarray(0x2200, 0x2200 + this.fw.bridge.payload.length)) !== sum(this.fw.bridge.payload)) return; // stays in boot loader
    if (this.flashed) { this.sig = this.fw.bridge.sig.slice(); this.build = 23; }
    const best = this.fresh ?? this.running; // boots the image written last, if valid
    if (this.valid[best - 1]) this.running = best;
    this.mode(DOCK);
  }
  async list() { return [...this.devices].map(([vid, pid]) => ({ vid, pid })); }
  async present(id) { return this.devices.has(id); }
  async open(id) {
    if (!this.devices.has(id)) throw new Error('Gerät nicht da');
    const s = this, [vid, pid] = id, alive = (op) => { if (!s.devices.has(id)) throw new Error('NO_DEVICE'); return s.#tick(op); };
    const ep = (addr, type) => ({ addr, type });
    const d = { vid, pid, bcdDevice: 0, claim: async () => {}, close: async () => {}, interfaces: id === BRIDGE
      ? [{ num: 0, cls: 255, eps: [ep(1, 2), ep(0x82, 2), ep(0x83, 3)] }, { num: 1, cls: 255, eps: [ep(4, 2), ep(0x85, 2), ep(0x86, 3)] }, { num: 2, cls: 255, eps: [] }] : [] };
    if (id === AUDIO) {
      d.hidOut = async (rep, b) => {
        await alive('audio');
        if (rep !== 4 || b.length !== 38) stall('audio report');
        const addr = b[2] << 8 | b[3], ee = b[0] & 0x20;
        if (b[0] & 0x40) {
          const data = b.slice(4, 4 + b[1]);
          if (!ee) { if (addr === 0x1000) s.audioReg = data[0]; }
          else { if (!(s.audioReg & 0x80)) stall('not parked'); s.writes.push('audio'); s.audioMem.set(data, addr); }
        } else s.audioSel = [ee, addr, b[1]];
      };
      d.hidIn = async (rep, len) => {
        await alive('audio'); if (rep !== 5 || len !== 35) stall('audio in');
        const [ee, a, n] = s.audioSel, out = new Uint8Array(34);
        out.set(ee ? s.audioMem.slice(a, a + n) : Uint8Array.of(s.audioReg));
        return out;
      };
    }
    if (id === DOCK) {
      d.hidOut = async (rep, b) => {
        await alive('dock');
        const k = b.join(); if (rep !== 0xee) stall('report');
        if (k === [0xbc, 0xa6, 0xb9, 0xa8].join()) s.mode(BRIDGE); else if (k === [0xbc, 0xa6, 0xb2, 0xb9].join()) s.mode(LOADER); else stall('mode');
      };
      d.hidIn = async (rep, len, feature) => { await alive('dock'); if (rep !== 0xef || len !== 16 || !feature) stall('ver'); return Uint8Array.from([0, 1, 0, 0, s.build, 0, 0, 0, ...s.sig, 0xaa, 8, 0, 0]); };
    }
    if (id === DOCK || id === LOADER) {
      let connected = false;
      d.vendorOut = async (req, v, i, data = []) => {
        await alive('bridge');
        if (req === 0xe2 && v === 0xa6bc) { connected = i === 0xb1b0; return; }
        if (!connected || id !== LOADER) stall('locked');
        if (req === 0xb3) { if (i < 0x1800 || i + data.length > 0x8000 || data.length > 128) stall('range'); s.writes.push('bridge'); s.flash.set(data, i); return; }
        if (req === 0xba) { s.flashed = true; return; }
        stall('req');
      };
      d.vendorIn = async (req, v, i, len) => {
        await alive('bridge');
        if (!connected) stall('locked');
        if (req === 0xb5 && len === 512) return s.flash.slice(0x1800, 0x1a00);
        if (req === 0xb2 && id === LOADER && len <= 64) return s.flash.slice(i, i + len);
        stall('req');
      };
    }
    if (id === BRIDGE) {
      const ptr = [0, 0]; let job = null, hpiReg;
      // As measured: after an unanswered read a port is dead until clear + 0xC9 for both directions.
      const notes = s.notes, dead = s.dead, there = () => job.addr === 0x51 || job.port === 0 && (job.addr === 8 || job.addr === 0x59 || (job.addr === 0x4a && s.hubAddr || job.addr === 0x39 && s.hub && !s.hub.mute?.()) && s.gpio);
      d.clear = async (n) => { await alive('i2c'); for (const t of [s.togOut[n], s.togIn[n]]) { t[0] = 0; if (!s.halfClear) t[1] = 0; } if (dead[n]) dead[n] |= 4; };
      const H = s.hpi, answer = (c) => { H.resp = c; H.intr = 1; };
      const hpiRead = (reg, n) => {
        if (reg === 0) return Uint8Array.of(0x94 | s.running);
        if (reg === 6) return Uint8Array.of(H.intr);
        if (reg === 0x7e) return Uint8Array.of(H.resp, 0).slice(0, n);
        if (reg === 0x10) return Uint8Array.from([...unhex('3a000000626e0100'), ...s.slots[0], ...s.slots[1], ...unhex('14000001')]);
        return new Uint8Array(n);
      };
      const hpiWrite = (reg, b) => {
        if (reg === 6) { H.intr &= ~b[0]; return; }
        if (reg === 0x200) { H.buf.set(b); return; }
        if (reg === 0x0a) { H.flashing = b[0] === 0x50; return answer(2); }
        if (reg === 0x0c) {
          const row = b[2] | b[3] << 8, slot = row === 0x1ff ? 0 : row === 0x1fe ? 1 : row < 0x100 ? 0 : 1;
          if (!H.flashing || b[0] !== 0x46 || slot === s.running - 1 || row < 0x14) return answer(7);
          s.writes.push('ccg4'); s.rows.set(row, H.buf.slice());
          if (row >= 0x1fe) s.valid[slot] = H.buf.some((x) => x); else s.valid[slot] = false;
          return answer(2);
        }
        if (reg === 0x0b) {
          const sl = b[0] - 1, good = s.valid[sl] && s.fw.ccg[sl].every((r) => s.rows.has(r.row) && s.rows.get(r.row).every((x, i) => x === r.data[i]));
          if (good) { s.slots[sl] = s.fw.ccgId.slice(); s.fresh = sl + 1; }
          return answer(good ? 2 : 8);
        }
        answer(5);
      };
      d.vendorOut = async (req, v, len) => {
        await alive('i2c');
        if (req === 0xdb) { if (s.noLine?.includes(v)) stall('gpio'); s.lines[len ? 'add' : 'delete'](v); return; } // wValue=gpio, wIndex=value(len arg)
        if (req === 0xc9) { const n = v >> 15, m = v & 1; s.waiting[n] = false; if (dead[n] & 4) { dead[n] |= 1 << m; if (dead[n] === 15) dead[n] = 0; } return; }
        if (req !== 0xc6 && req !== 0xc7) stall('req');
        if (s.waiting[v >> 15]) stall('busy');
        job = { rd: req === 0xc7, port: v >> 15, addr: v >> 8 & 127, len, stop: v & 1 };
      };
      d.vendorIn = async (req, v) => { await alive('i2c'); if (req === 0xda) return s.noLine?.includes(v) ? stall('gpio') : Uint8Array.of(0, +s.lines.has(v)); if (req !== 0xc8) stall('req'); return Uint8Array.of(dead[v >> 15] ? 0x25 : 0, 0, 0); };
      d.bulkOut = async (e, b) => {
        await alive('i2c');
        if (!job || job.rd || b.length !== job.len || e !== [1, 4][job.port]) stall('bulk');
        if (dead[job.port]) stall('dead port');
        const t = s.togOut[job.port], fresh = t[0] === t[1]; t[0] ^= 1;
        if (!fresh) { s.waiting[job.port] = true; return; } // taken for a repeat: confirmed, then dropped
        t[1] ^= 1;
        if (!there()) { if (s.blocks && s.gpio && job.port === 0) stall('timeout'); const quiet = b.length < 2; // a real 40A9 confirms any single byte
           notes[job.port].push(quiet ? [0x80, 0, 0] : [0xa5, b.length, 0]); if (!quiet) dead[job.port] = 8; return; }
        notes[job.port].push([job.stop ? 0x80 : 0xa0, 0, 0]);
        if (job.addr === 0x39) await s.hub.write(0, 0x39, b);
        else if (job.addr === 0x51) {
          const a = b[0] << 8 | b[1]; ptr[job.port] = a;
          if (b.length > 2) { const page = b.slice(2); if (a % 64 + page.length > 64) stall('page'); s.writes.push('hx3'); s.ee[job.port].set(page, a); }
        } else if (job.addr === 8 && job.port === 0) { hpiReg = b[0] | b[1] << 8; if (b.length > 2) hpiWrite(hpiReg, b.slice(2)); }
      };
      d.bulkIn = async (e, len) => {
        const np = [0x83, 0x86].indexOf(e);
        if (np >= 0) { if (!notes[np].length) stall('no note'); return Uint8Array.from(notes[np].shift()); }
        await alive('i2c');
        if (!job?.rd || len !== job.len || e !== [0x82, 0x85][job.port]) stall('bulk');
        if (dead[job.port]) stall('dead port');
        if (len > 28) stall('timeout');
        const t = s.togIn[job.port], fresh = t[0] === t[1]; t[1] ^= 1; if (!fresh) stall('dropped as a repeat'); t[0] ^= 1;
        if (s.blocks && s.gpio && job.port === 0) stall('timeout');
        if (!there() || job.addr === 8 && hpiReg === undefined) { notes[job.port].push([0x25, len, 0]); dead[job.port] = 8; return new Uint8Array(0); }
        notes[job.port].push([0, 0, 0]);
        if (job.addr === 0x39) return s.hub.read(0, 0x39, len);
        if (job.addr === 0x4a) return new Uint8Array(len);
        if (job.addr === 0x59) return new Uint8Array(len).fill(255);
        if (job.addr === 8) { const r = hpiRead(hpiReg, len); hpiReg = undefined; return r; }
        if (job.addr === 0x51) { const a = ptr[job.port]; ptr[job.port] += len; return s.ee[job.port].slice(a, a + len); }
      };
    }
    return d;
  }
}
