// A simulated display hub, shared by the tests.
import assert from 'node:assert/strict';

export function image(ver) {
  const u = Uint8Array.from({ length: 65386 }, (_, i) => (i * 13 + (i >> 7)) & 255);
  u.set([0, 255, 255, 255, 255, 255, 255, 0]); u[0x100] = 0x11; u.set([2, 0x13], 0x10e);
  u.set([0x90, 0xcc, 0x24, 0x53, 0x59, 0x4e, 0x41, 0, 0, 0x10, ...ver], 0x5e1);
  return u;
}
// Mailbox model after fwupd's dell-dock code. Flash can only clear bits, as the real one.
export class Chip {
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
    else if (cmd === 0x14 && this.noErase) rc = 3;
    else if (cmd === 0x14) { assert.deepEqual(Array.from(this.get(D, 2)), [255, 255]); this.flash.fill(255); this.erases++; }
    else if (cmd === 0x20) { this.onWrite?.(off); const d = this.get(D, len); d.forEach((x, i) => { this.flash[off + i] &= x; }); if (this.bad > 0) { this.bad--; this.flash[off] ^= 1; } }
    else rc = 2;
    this.set(0x200112, [cmd, rc]);
  }
}
