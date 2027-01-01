// Two ways to reach USB with the same device interface:
//   AndroidTransport  the APK's bridge to android.hardware.usb
//   WebTransport      WebUSB for the bridge chip, WebHID for the two HID interfaces
import { hex, unhex } from './firmware.js';

export const AUDIO = [0x17ef, 0x3063], DOCK = [0x17ef, 0x3060], BRIDGE = [0x04b4, 0x5218], LOADER = [0x04b4, 0x00fa];
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const idOf = ([v, p]) => v.toString(16).padStart(4, '0') + ':' + p.toString(16).padStart(4, '0');

export class AndroidTransport {
  kind = 'android';
  #n = 0; #wait = new Map();
  constructor(native) {
    this.native = native;
    window.__docktor = (n, ok, value) => { const w = this.#wait.get(n); this.#wait.delete(n); if (w) ok ? w[0](value) : w[1](new Error(value)); };
  }
  call(op, ...args) {
    const n = ++this.#n;
    return new Promise((res, rej) => { this.#wait.set(n, [res, rej]); this.native.call(n, op, JSON.stringify(args)); });
  }
  async list() { return JSON.parse(await this.call('list')); }
  async present([vid, pid]) { return (await this.list()).some((d) => d.vid === vid && d.pid === pid); }
  async open([vid, pid]) {
    const info = JSON.parse(await this.call('open', vid, pid)), h = info.handle;
    const hid = info.interfaces.find((i) => i.cls === 3)?.num;
    let hidReady = false;
    const claimHid = async () => { if (!hidReady) { await this.call('claim', h, hid); hidReady = true; } };
    const ctrlIn = async (type, req, val, idx, len, to = 2000) => unhex(await this.call('ctrlIn', h, type, req, val, idx, len, to));
    const ctrlOut = (type, req, val, idx, data = [], to = 4000) => this.call('ctrlOut', h, type, req, val, idx, hex(Uint8Array.from(data)), to);
    return {
      vid, pid, interfaces: info.interfaces, bcdDevice: info.bcdDevice,
      vendorIn: (req, val, idx, len) => ctrlIn(0xc0, req, val, idx, len),
      vendorOut: (req, val, idx, data) => ctrlOut(0x40, req, val, idx, data),
      claim: (n) => this.call('claim', h, n),
      bulkOut: (ep, data) => this.call('bulkOut', h, ep, hex(data), 2000),
      bulkIn: async (ep, len, to = 1500) => unhex(await this.call('bulkIn', h, ep, len, to)),
      clear: (n) => this.call('clear', h, n), // all pipes of one interface
      async hidOut(id, body) { await claimHid(); await ctrlOut(0x21, 9, 0x200 | id, hid, [id, ...body]); },
      // len counts the report ID byte. The dock's 0xEF report comes without one.
      async hidIn(id, len, feature = false) {
        await claimHid();
        let r;
        if (feature) r = await ctrlIn(0xa1, 1, 0x300 | id, hid, len);
        else try { r = await ctrlIn(0xa1, 1, 0x100 | id, hid, len); } catch { r = await ctrlIn(0xa1, 1, 0x300 | id, hid, len); }
        return r[0] === id ? r.slice(1) : r;
      },
      close: () => this.call('close', h),
    };
  }
}

export class WebTransport {
  kind = 'web';
  // ask(message, fn) shows a button, because the browser only opens its device
  // chooser from a tap. Supplied by the page.
  constructor(ask) { this.ask = ask; }
  static available() { return 'usb' in navigator; }
  async list() {
    const a = [...await navigator.usb.getDevices(), ...('hid' in navigator ? await navigator.hid.getDevices() : [])];
    return a.map((d) => ({ vid: d.vendorId, pid: d.productId }));
  }
  // null = cannot tell: the browser only lists devices that were already granted
  async present([vid, pid]) { return (await this.list()).some((d) => d.vid === vid && d.pid === pid) || null; }
  async #grant(api, [vendorId, productId], what) {
    if (!(api in navigator)) throw new Error('Dieser Browser kann ' + what + ' nicht erreichen. Nimm die Android-App.');
    const get = async () => (await navigator[api].getDevices()).find((d) => d.vendorId === vendorId && d.productId === productId);
    let d = await get();
    if (!d) {
      await this.ask(what + ' freigeben', () => navigator[api].requestDevice({ filters: [{ vendorId, productId }] }));
      d = await get();
    }
    if (!d) throw new Error('Kein Zugriff auf ' + what + '. Im Chrome für Android geht das erst ab Android 17, sonst hilft die Android-App.');
    return d;
  }
  async open(id) {
    const [vid, pid] = id, isHid = id === AUDIO || id === DOCK;
    let usb, hid;
    const needHid = async () => { if (!hid) { hid = await this.#grant('hid', id, id === AUDIO ? 'das Audio-Gerät' : 'das Dock'); if (!hid.opened) await hid.open(); } return hid; };
    const needUsb = async () => {
      if (!usb) { usb = await this.#grant('usb', id, 'die USB-Bridge'); if (!usb.opened) await usb.open(); if (!usb.configuration) await usb.selectConfiguration(1); }
      return usb;
    };
    if (!isHid) await needUsb(); else await needHid();
    const setup = (requestType, recipient, request, value, index) => ({ requestType, recipient, request, value, index });
    const check = (r) => { if (r.status !== 'ok') throw new Error('USB: ' + r.status); return r; };
    const pending = new Map();
    if (hid) hid.oninputreport = (e) => pending.get(e.reportId)?.(new Uint8Array(e.data.buffer));
    const limit = (p, ms, what) => Promise.race([p, sleep(ms).then(() => { throw new Error(what + ': keine Antwort'); })]);
    let early = null;
    // WebUSB cannot cancel a transfer. One that timed out stays queued and would swallow the next
    // answer, so the next read takes it over. Always a full packet, so that any answer fits.
    const queued = new Map();
    const receive = async (ep, to) => {
      const p = queued.get(ep) || usb.transferIn(ep & 15, 64);
      queued.set(ep, p); p.catch(() => {});
      let late; const r = await Promise.race([p.catch((e) => { queued.delete(ep); throw e; }), new Promise((res) => { late = setTimeout(res, to); })]);
      clearTimeout(late);
      if (!r) throw new Error('USB: keine Antwort');
      queued.delete(ep);
      return new Uint8Array(check(r).data.buffer);
    };
    return {
      vid, pid, bcdDevice: null,
      get interfaces() {
        return usb.configuration.interfaces.map((i) => ({ num: i.interfaceNumber, cls: i.alternate.interfaceClass,
          eps: i.alternate.endpoints.map((e) => ({ addr: e.endpointNumber | (e.direction === 'in' ? 128 : 0), type: e.type === 'bulk' ? 2 : 3 })) }));
      },
      vendorIn: async (req, val, idx, len) => new Uint8Array(check(await (await needUsb()).controlTransferIn(setup('vendor', 'device', req, val, idx), len)).data.buffer),
      vendorOut: async (req, val, idx, data = []) => check(await (await needUsb()).controlTransferOut(setup('vendor', 'device', req, val, idx), Uint8Array.from(data))).bytesWritten,
      claim: async (n) => (await needUsb()).claimInterface(n),
      bulkOut: async (ep, data) => check(await usb.transferOut(ep & 15, data)).bytesWritten,
      bulkIn: (ep, len, to = 1500) => receive(ep, to),
      async clear(n) {
        for (const e of usb.configuration.interfaces.find((i) => i.interfaceNumber === n).alternate.endpoints) {
          if (e.type !== 'bulk') continue;
          await usb.clearHalt(e.direction, e.endpointNumber);
          if (e.direction === 'in' && queued.has(e.endpointNumber | 128)) try { await receive(e.endpointNumber | 128, 50); } catch { /* nothing late */ }
        }
      },
      async hidOut(id2, body) {
        // WebHID has no GET_REPORT for input reports: listen before sending.
        if (id === AUDIO) early = new Promise((res) => pending.set(5, res));
        await hid.sendReport(id2, Uint8Array.from(body));
      },
      async hidIn(id2) {
        if (id === AUDIO) return limit(early, 2000, 'Audio');
        const r = new Uint8Array((await hid.receiveFeatureReport(id2)).buffer);
        return r[0] === id2 ? r.slice(1) : r;
      },
      async close() { try { await hid?.close(); } catch {} try { await usb?.close(); } catch {} },
    };
  }
}
