// Order of work: look first, write only what is older, then look again.
import { AUDIO, DOCK, BRIDGE, LOADER, sleep } from './usb.js';
import * as D from './dock.js';
import { diagnose } from './dphub.js';

// The display hub sits on DisplayPort AUX; a second, unconfirmed path reaches it over I2C.
export const PARTS = ['audio', 'bridge', 'hx3t1', 'hx3t2', 'ccg4', 'dphub'];
// Write paths that have never run on a real dock.
export const UNTESTED = new Set(['hx3t1', 'hx3t2', 'ccg4']);

export class Flow {
  results = {};
  // pause: the long waits of the hub search, shortened by the tests
  constructor(transport, fw, ui, pause = sleep) { this.t = transport; this.fw = fw; this.ui = ui; this.pause = pause; }

  set(id, r) { this.results[id] = r; this.ui.status(id, r); this.ui.log(`${id}: ${r.state}${r.version ? ' ' + r.version : ''}${r.why ? ' (' + r.why + ')' : ''}`); }

  async wait(id, ms = 12000) {
    const end = Date.now() + ms;
    for (;;) {
      const p = await this.t.present(id);
      if (p) return true;
      if (p === null && Date.now() > end - ms + 3000) return true; // browser: open() will ask
      if (Date.now() > end) return false;
      await sleep(250);
    }
  }
  async use(id, fn) {
    const d = await this.t.open(id);
    try { return await fn(d); } finally { try { await d.close(); } catch { /* already gone */ } }
  }
  async #toBridge() {
    if (await this.t.present(BRIDGE)) return;
    this.ui.step('Dock in den Wartungsmodus schalten');
    await this.use(DOCK, D.enterBridge);
    await sleep(1500);
    if (!await this.wait(BRIDGE)) throw new Error('Der Wartungsmodus kam nicht hoch. Dock 10 Sekunden vom Strom trennen und neu prüfen.');
  }
  async #power(why) { await this.ui.powerCycle(why, (stopped) => this.#backAfterPower(stopped)); await sleep(500); }
  async #backAfterPower(stopped) {
    while (!stopped() && await this.t.present(AUDIO)) await sleep(400);
    for (let calm = 0; !stopped() && calm < 4;) { calm = await this.t.present(AUDIO) && await this.t.present(DOCK) ? calm + 1 : 0; await sleep(700); }
  }
  async #guard(id, fn) {
    this.ui.status(id, { state: 'busy' });
    try { this.set(id, await fn()); } catch (e) { this.set(id, { state: 'error', why: e.message }); }
  }

  async check() {
    this.results = {};
    this.set('dphub', { state: 'idle' });
    if (await this.t.present(LOADER)) {
      for (const id of PARTS) if (id !== 'dphub') this.set(id, { state: 'unknown', why: 'Erst das Bridge-Update abschließen.' });
      this.set('bridge', { state: 'old', version: 'Update unterbrochen' });
      return this.results;
    }
    if (await this.t.present(DOCK) === false && await this.t.present(BRIDGE) === false && await this.t.present(AUDIO) === false) throw new Error('Kein Dock gefunden. Dock ans Netzteil, dann mit dem USB-C-Kabel ans Handy.');
    this.ui.step('Audio prüfen');
    await this.#guard('audio', () => this.use(AUDIO, D.audioCheck));
    this.ui.step('Bridge prüfen');
    if (await this.t.present(BRIDGE)) this.set('bridge', { state: 'later', why: 'Das Dock war schon im Wartungsmodus.' });
    else await this.#guard('bridge', () => this.use(DOCK, (d) => D.bridgeCheck(d, this.fw.bridge)));
    try { await this.#toBridge(); } catch (e) {
      for (const id of ['hx3t1', 'hx3t2', 'ccg4']) this.set(id, { state: 'error', why: e.message });
      return this.results;
    }
    await this.use(BRIDGE, async (d) => {
      const bus = await D.i2c(d);
      this.ui.step('USB-Hubs und Stromversorgung prüfen');
      await this.#guard('ccg4', () => D.ccgCheck(bus, this.fw.ccgId));
      for (const p of [0, 1]) await this.#guard('hx3t' + (p + 1), async () => {
        const { now, ...r } = await D.hx3Check(bus, p, this.fw.hx3[p], (f) => this.ui.progress('hx3t' + (p + 1), f));
        return r;
      });
    });
    return this.results;
  }

  // The display hub is left out: its write path is not wired up, so it must not be offered.
  plan() {
    return PARTS.filter((id) => id !== 'dphub' && this.results[id]?.state === 'old').map((id) => ({ id, untested: UNTESTED.has(id) }));
  }

  // ids: the parts the person chose. Stops at the first error.
  async update(ids) {
    const want = (id) => ids.includes(id) && this.results[id]?.state === 'old';
    const prog = (id) => (f) => this.ui.progress(id, f);
    const run = async (id, name, fn) => {
      this.ui.step(name + ' schreiben'); this.ui.writing(true);
      try { await fn(); this.set(id, { state: 'written' }); }
      catch (e) { this.set(id, { state: 'error', why: e.message }); throw e; }
      finally { this.ui.writing(false); }
    };
    // Looks again right before writing: the dock may have been swapped since the check.
    const still = async (look, write) => {
      const r = await look();
      if (r.state === 'old') return write(r);
      if (r.state !== 'ok') throw new Error('Der Chip meldet sich anders als bei der Prüfung. Es wurde nichts geschrieben.');
    };
    const loaderNow = await this.t.present(LOADER);
    if (!loaderNow && ['hx3t1', 'hx3t2', 'ccg4'].some(want)) {
      await this.#toBridge();
      await this.use(BRIDGE, async (d) => {
        const bus = await D.i2c(d);
        for (const p of [1, 0]) {
          const id = 'hx3t' + (p + 1), image = this.fw.hx3[p];
          if (want(id)) await run(id, 'USB-Hub ' + (p + 1), async () => {
            await still(() => D.hx3Check(bus, p, image, () => {}), ({ now }) => D.hx3Write(bus, p, image, now, prog(id), this.ui.backup));
          });
        }
        if (want('ccg4')) await run('ccg4', 'USB-PD-Controller', () => still(() => D.ccgCheck(bus, this.fw.ccgId), ({ slot }) => D.ccgWrite(bus, this.fw.ccg[slot], slot, prog('ccg4'))));
      });
    }
    if (want('audio')) await run('audio', 'Audio', () => this.use(AUDIO, (d) => still(() => D.audioCheck(d), () => D.audioWrite(d, this.fw.audio, prog('audio')))));
    if (!loaderNow) await this.#power('Damit das Dock die neuen Daten lädt');
    if (want('bridge')) {
      if (!loaderNow) {
        const now = await this.use(DOCK, (d) => D.bridgeCheck(d, this.fw.bridge));
        if (now.state !== 'old') throw new Error('Die Bridge meldet sich anders als bei der Prüfung. Es wurde nichts geschrieben.');
        await this.use(DOCK, D.enterLoader);
        await sleep(1500);
        if (!await this.wait(LOADER)) throw new Error('Der Update-Modus der Bridge kam nicht hoch. Es wurde nichts geschrieben.');
      }
      await run('bridge', 'Bridge', () => this.use(LOADER, (d) => D.bridgeWrite(d, this.fw.bridge, prog('bridge'), this.ui.backup)));
      await this.#power('Damit die Bridge neu startet');
    }
    this.ui.step('Ergebnis kontrollieren');
    return this.check();
  }
  // Searches for the display hub over I2C. Reads and backs up only; writes no firmware.
  async searchDisplayHub() {
    await this.#toBridge();
    const log = (m) => this.ui.log(m);
    const progress = (f) => this.ui.progress('dphub', f);
    this.ui.step('Display-Hub suchen');
    let r;
    try { r = await this.use(BRIDGE, async (d) => diagnose(d, await D.i2c(d), { log, progress, wait: this.pause })); }
    catch (e) { r = { state: 'error', why: 'Der Display-Hub antwortet, die Abfrage brach aber ab: ' + e.message }; }
    if (r.now) { try { await this.ui.backup('display-hub-sicherung.bin', r.now); } catch (e) { log('Sicherung nicht gespeichert: ' + e.message); } }
    if (r.state === 'offsite') {
      // Nothing answered on 0x39. Fall back to a broad scan of both buses.
      const scan = await this.use(BRIDGE, (d) => D.dphubScan(d, log, this.pause));
      if (scan.news.length) { this.set('dphub', { state: 'unknown', version: scan.news.join(', '), why: 'Eine andere Adresse hat geantwortet. Update von hier nicht möglich.' }); return scan; }
    }
    this.set('dphub', r);
    return r;
  }

  // Leaves maintenance mode.
  finish() { return this.#power('Damit das Dock wieder normal arbeitet'); }
}
