// Order of work: look first, write only what is older, then look again.
import { AUDIO, DOCK, BRIDGE, LOADER, sleep } from './usb.js';
import * as D from './dock.js';
import { diagnose, write as writeHub, torn, sameFirmware, validImage, fullImage, BOARD, GOAL } from './dphub.js';
import { same, sha256 } from './firmware.js';

// The display hub sits on DisplayPort AUX; a second, unconfirmed path reaches it over I2C.
export const PARTS = ['audio', 'bridge', 'hx3t1', 'hx3t2', 'ccg4', 'dphub'];
// Write paths that have never run on a real dock.
export const UNTESTED = new Set(['hx3t1', 'hx3t2', 'ccg4']);

export class Flow {
  results = {};
  // pause: the long waits of the hub search, shortened by the tests
  constructor(transport, fw, ui, pause = sleep) { this.t = transport; this.fw = fw; this.ui = ui; this.pause = pause; this.goal = fw.dphubSha || GOAL; }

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
    this.results = {}; this.hub = null;
    this.stuck = !!(await this.ui.journal.load())?.open; // a display-hub write broke off: keep the dock powered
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

  // The display hub is left out: it has its own checks and its own button, see writeDisplayHub().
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
  // Afterwards results.dphub.unlock says whether a write is allowed: 'update', 'repair' or undefined.
  async searchDisplayHub() {
    this.hub = null;
    await this.#toBridge();
    const log = (m) => this.ui.log(m);
    const progress = (f) => this.ui.progress('dphub', f);
    this.ui.step('Display-Hub suchen');
    let r;
    try { r = await this.use(BRIDGE, async (d) => diagnose(d, await D.i2c(d), { log, progress, wait: this.pause, goal: this.goal, hold: () => this.stuck })); }
    catch (e) { r = { state: 'error', why: (e.answered ? 'Der Display-Hub antwortet, die Abfrage brach aber ab: ' : 'Die Suche nach dem Display-Hub brach ab: ') + e.message }; }
    if (r.now) {
      let saved = true;
      try { await this.ui.backup('display-hub-sicherung.bin', r.now); } catch (e) { saved = false; log('Sicherung nicht gespeichert: ' + e.message); }
      this.hub = { r, saved };
      return this.judgeDisplayHub();
    }
    if (r.state === 'offsite' && !this.stuck) { // the scan drops the lines at its end
      // Nothing answered on 0x39. Fall back to a broad scan of both buses.
      this.ui.step('Alle I2C-Adressen absuchen, das kann einige Minuten dauern');
      const scan = await this.use(BRIDGE, (d) => D.dphubScan(d, log, this.pause, progress));
      if (scan.news.length) { this.set('dphub', { state: 'unknown', version: scan.news.join(', '), why: 'Eine andere Adresse hat geantwortet. Update von hier nicht möglich.' }); return scan; }
    }
    this.set('dphub', r);
    return r;
  }

  /** Decides offline whether the display hub may be written. Runs again when the firmware file is added later. */
  async judgeDisplayHub() {
    const { r, saved } = this.hub, file = this.fw.dphub, checks = r.checks.slice(), journal = await this.ui.journal.load();
    const check = (name, ok, detail) => { checks.push({ name, ok, detail }); this.ui.log(`Prüfung ${name}: ${ok ? 'bestanden' : 'NICHT bestanden'}${detail ? ', ' + detail : ''}`); return ok; };
    const passed = (...names) => names.every((n) => checks.find((c) => c.name === n)?.ok);
    check('Firmwaredatei 3.13.005', !!file && await sha256(file) === this.goal, file ? '' : 'Datei fehlt');
    check('Sicherung gespeichert', saved, '');
    let unlock;
    const talks = passed('Zweimal gleich gelesen', 'Prüfsumme gesamt', 'Prüfsumme Teilbereich', 'Firmwaredatei 3.13.005', 'Sicherung gespeichert');
    // An update that broke off leaves no valid image, or one that only looks valid at the start.
    // A mixture of both images proves it even if the note was closed meanwhile by a second dock with the same old firmware.
    const whole = !!journal && (r.sha === this.goal ? sameFirmware(r.now, fullImage(file || r.now)) : sameFirmware(r.now, journal.backup));
    const broken = !!journal?.backup && r.sha !== this.goal && !whole && (journal.open && !validImage(r.now) || !!file && torn(r.now, journal.backup, fullImage(file)));
    if (broken) { if (talks && [BOARD, 0, 0xffff].includes(r.board)) unlock = 'repair'; }
    else if (r.state === 'old') {
      check('Kein anderes Update offen', !journal?.open || sameFirmware(r.now, journal.backup), 'es darf kein abgebrochenes Update von einem anderen Dock geben');
      if (checks.every((c) => c.ok)) unlock = 'update';
    }
    // The chip holds complete firmware, old or new: nothing is open any more.
    if (journal?.open && whole && passed('Zweimal gleich gelesen', 'Prüfsumme gesamt')) { await this.ui.journal.save({ ...journal, open: false }); this.stuck = false; }
    if (broken) this.stuck = true;
    this.ui.log('Freigabe zum Schreiben: ' + (unlock === 'update' ? 'ja, alle Prüfungen bestanden' : unlock === 'repair' ? 'ja, abgebrochenes Update fortsetzen' : 'nein, ' + (r.state === 'old' || broken ? checks.filter((c) => !c.ok).map((c) => c.name).join(', ') : r.state === 'ok' ? 'schon aktuell' : r.why || r.state)));
    const res = { ...r, checks, unlock, broken, ...(broken ? { state: 'old', version: 'Update unterbrochen' } : {}) };
    this.set('dphub', res);
    return res;
  }

  /** Writes the display firmware. Only after searchDisplayHub() in this session has unlocked it. */
  async writeDisplayHub() {
    const seen = this.results.dphub, file = this.fw.dphub, log = (m) => this.ui.log(m);
    if (!seen?.unlock || !this.hub) throw new Error('Das Display-Update ist nicht freigegeben.');
    const journal = await this.ui.journal.load(), repair = seen.unlock === 'repair';
    this.hub = null; seen.unlock = undefined; // one search, one attempt
    this.ui.step('Display-Firmware schreiben'); this.ui.writing(true);
    const secure = async (backup) => {
      await this.ui.journal.save({ open: true, time: new Date().toISOString(), backup });
      const back = await this.ui.journal.load();
      if (!back?.open || !same(back.backup, backup)) throw new Error('Die Sicherung ließ sich auf dem Gerät nicht ablegen. Es wurde nichts geschrieben.');
      this.stuck = true; // from here on until the chip verifiably holds complete firmware
      log('Sicherung in der App abgelegt, SHA-256 ' + await sha256(backup));
    };
    let result = new Error('Der Display-Hub antwortet nicht mehr. Es wurde nichts geschrieben.');
    try {
      await this.#toBridge();
      await this.use(BRIDGE, async (d) => diagnose(d, await D.i2c(d), {
        log, wait: this.pause, goal: this.goal, hold: () => this.stuck, progress: (f) => this.ui.progress('dphub', f),
        // Runs while the lines are up. The dock may have been swapped since the search, so compare everything again.
        use: async (hub, r) => {
          if (r.board !== seen.board || r.sha !== seen.sha || !same(r.now, seen.now)) throw new Error('Der Display-Hub meldet sich anders als bei der Prüfung. Es wurde nichts geschrieben.');
          log('Display-Hub unverändert seit der Prüfung, Schreiben beginnt');
          try { await writeHub(hub, file, r.now, { ...(repair ? { backup: journal.backup } : {}), secure, goal: this.goal, log, progress: (f) => this.ui.progress('dphub', f) }); } catch (e) { if (e.intact) this.stuck = false; throw e; }
          this.stuck = false; result = null;
        },
      }));
      if (result) throw result;
    } catch (e) {
      if (e.intact) await this.ui.journal.save({ ...await this.ui.journal.load(), open: false });
      this.set('dphub', { state: 'error', why: e.message });
      throw e;
    } finally { this.ui.writing(false); }
    await this.ui.journal.save({ ...await this.ui.journal.load(), open: false });
    this.set('dphub', { state: 'written' });
    log('Display-Firmware geschrieben und geprüft. Jetzt Neustart und Endkontrolle.');
    await this.#power('Damit der Display-Hub mit der neuen Firmware startet');
    await this.check();
    const end = await this.searchDisplayHub();
    log('Endkontrolle nach dem Neustart: ' + (end.state === 'ok' ? 'bestanden, Display-Hub läuft und enthält 3.13.005' : 'NICHT bestanden, ' + (end.why || end.state)));
    return end;
  }

  // Leaves maintenance mode.
  finish() { return this.#power('Damit das Dock wieder normal arbeitet'); }
}
