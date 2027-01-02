import { Flow, PARTS } from './flow.js';
import { AndroidTransport, WebTransport } from './usb.js';
import { SimTransport, demoFirmware } from './sim.js';
import { identify, prepare, MANIFEST, hex } from './firmware.js';
import * as store from './store.js';
import { Stage } from './stage.js';

const $ = (id) => document.getElementById(id);
const native = window.DocktorUsb;
const NAME = { audio: 'Audio', bridge: 'Bridge', hx3t1: 'USB-Hub 1', hx3t2: 'USB-Hub 2', ccg4: 'USB-PD', dphub: 'Display-Hub' };
const ABOUT = {
  audio: 'Kopfhörerbuchse. Ziel ist 04-0E-99.',
  bridge: 'Cypress-Chip, über den das Dock sich meldet und gewartet wird. Ziel ist 0.1.0.23.',
  hx3t1: 'Erster USB-Hub (HX3). Ziel ist 1.14.7.183.', hx3t2: 'Zweiter USB-Hub (HX3).',
  ccg4: 'Handelt Strom und USB-C-Modus aus (CCG4). Ziel ist 1.3.40.',
  dphub: 'Verteilt das Bild auf die Monitore (Synaptics VMM2322). Lenovo aktualisiert ihn über den DisplayPort-Hilfskanal. Diese App probiert einen zweiten Weg über I2C, der am 40A9 noch nicht bestätigt ist. Sie sucht, liest und sichert ihn zuerst. Das Schreiben gibt sie nur frei, wenn jede Prüfung stimmt. Ein Monitor sollte angeschlossen und an sein.',
};
const WORD = { ok: 'aktuell', old: 'veraltet', newer: 'neuer als das Paket', unknown: 'nicht bewertet', error: 'Fehler', busy: 'wird geprüft', written: 'Neustart nötig', offsite: 'keine Antwort', later: 'wird später geprüft', idle: 'offen' };
let files = {}, flow, demo = false, lines = [], busy = false;

// The log survives a crash: it is kept on the device and goes on in the next session, so one file tells it all.
let keep = Promise.resolve();
function log(s) {
  lines.push(new Date().toTimeString().slice(0, 8) + ' ' + s); if (lines.length > 3000) lines.splice(0, lines.length - 3000);
  $('log').textContent = lines.join('\n');
  if (!demo) { const copy = lines.slice(); keep = keep.then(() => store.put('log', copy)).catch(() => {}); }
}
function show(title, text = '', actions = []) {
  $('title').textContent = title; $('text').textContent = text; $('files').hidden = true; $('bar').hidden = true; $('choice').replaceChildren();
  $('actions').replaceChildren(...actions.map(([label, fn, main]) => { const b = document.createElement('button'); b.textContent = label; if (main) b.className = 'main'; b.onclick = fn; return b; }));
}
const chip = (id) => document.querySelector(`[data-id=${id}]`);
function paint(id, r) { const c = chip(id); c.dataset.state = r.state; c.querySelector('i').textContent = WORD[r.state]; c.why = [r.version && `Im Dock: ${r.version}.`, r.why].filter(Boolean).join(' '); stage?.setState(id, r.state); }
function blank() { for (const id of PARTS) { const c = chip(id); delete c.dataset.state; c.querySelector('i').textContent = ''; c.why = ''; stage?.setState(id, 'idle'); } current = null; for (const id of PARTS) chip(id).removeAttribute('aria-current'); $('detail').textContent = 'Tippe auf einen Chip im Dock, um mehr zu erfahren.'; }
let current = null, lock = null;
for (const id of PARTS) chip(id).onclick = () => {
  for (const p of PARTS) chip(p).setAttribute('aria-current', p === id);
  current = id; $('detail').textContent = [NAME[id] + '. ' + ABOUT[id], chip(id).why].filter(Boolean).join(' ');
};

// 3D dock. Falls back to a flat grid if WebGL is missing.
let stage = null;
try {
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  stage = new Stage($('stage'), reduced);
  const place = () => {
    const rect = $('board').getBoundingClientRect(); if (!rect.width) return;
    const pos = stage.labelPositions(rect);
    for (const id of PARTS) { const c = chip(id); c.style.left = pos[id].x + 'px'; c.style.top = pos[id].y + 'px'; }
  };
  stage.start(place); place();
} catch (e) { $('board').classList.add('flat'); }

async function saveFile(name, data) {
  if (native) return native.save(name, hex(data));
  const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([data])); a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}
const saveLog = () => saveFile('docktor-protokoll.txt', new TextEncoder().encode(lines.join('\n') + '\n'));
$('savelog').onclick = saveLog;
const LOG = ['Protokoll speichern', saveLog];

const ui = {
  log, status: paint,
  step: (t) => { show(t, 'Kabel und Netzteil nicht anfassen.'); log(t); },
  progress: (id, f) => { $('bar').hidden = false; $('bar').value = Math.min(1, f); },
  // The backup of a display-hub write, with a mark while the chip has no complete firmware.
  journal: { load: () => (demo ? undefined : store.get('hub')), save: (j) => (demo ? undefined : store.put('hub', j)) },
  writing: (on) => { native?.writing(on); if (on) navigator.wakeLock?.request('screen').then((l) => { lock = l; }, () => {}); else { lock?.release(); lock = null; } window.onbeforeunload = on ? (e) => e.preventDefault() : null; },
  backup: async (name, data) => { if (!demo) await saveFile(name, data); log('Sicherung: ' + name); },
  // Resolves on the button or, where USB can be watched, as soon as the dock is back.
  powerCycle: (why, auto) => new Promise((res) => {
    let done = false;
    const end = () => { if (!done) { done = true; res(); } };
    show('Dock vom Strom trennen', `${why}: Netzteil und USB-C-Kabel abziehen, 10 Sekunden warten, erst das Netzteil und dann das USB-C-Kabel wieder anstecken.`,
      [['Dock ist wieder dran', () => { if (demo) flow.t.powerCycle(); end(); }, true]]);
    if (flow.t.kind === 'android') auto(() => done).then(end, () => {});
  }),
};
const ask = (what, fn) => new Promise((res, rej) => show('Zugriff erlauben', `Chrome braucht deine Erlaubnis, um ${what}.`, [['Gerät auswählen', async () => { try { await fn(); res(); } catch (e) { rej(new Error(e.name === 'NotFoundError' ? 'Kein Gerät ausgewählt.' : e.message)); } }, true]]));

async function guarded(fn) {
  if (busy) return; busy = true;
  try { await fn(); } catch (e) {
    log('Abbruch: ' + e.message);
    show('Hier ging es nicht weiter', e.message, [['Noch einmal prüfen', check, true], LOG]);
  } finally { busy = false; }
}
const check = () => guarded(async () => { blank(); await flow.check(); summary(); });

function summary() {
  const plan = flow.plan(), r = flow.results, failed = PARTS.filter((id) => r[id]?.state === 'error');
  const back = ['Dock in den Normalbetrieb bringen', () => guarded(async () => { await flow.finish(); home('Fertig. Das Dock arbeitet wieder normal.'); })];
  const hub = ['Display-Hub suchen', () => guarded(async () => { await flow.searchDisplayHub(); summary(); })];
  const d = r.dphub || {}, looked = d.state !== 'idle';
  const add = d.checks?.some((c) => !c.ok && c.name.startsWith('Firmwaredatei')) ? [['Display-Firmware auswählen', pick]] : [];
  if (flow.stuck) {
    // Losing power now could leave the dock without a picture for good, so nothing here asks for it.
    const go = d.unlock ? [['Abgebrochenes Update fortsetzen', confirmHub, true], hub] : [[hub[0], hub[1], true]];
    return show('Ein Display-Update ist noch offen', [`Ein früherer Schreibvorgang wurde nicht fertig. Das Dock am Netzteil lassen.`, d.why, looked && !d.unlock && failedChecks(d)].filter(Boolean).join('\n\n'),
      [...go, ...add, LOG, ['Das ist ein anderes Dock', () => { flow.stuck = false; summary(); }]]);
  }
  const write = d.unlock ? [['Display-Firmware schreiben …', confirmHub]] : [];
  const hubText = d.now ? `Display-Hub: Version ${d.version || 'unbekannt'}. ${d.unlock ? `Alle ${d.checks.length} Prüfungen sind bestanden, das Schreiben ist freigegeben.` : d.state === 'ok' ? 'Er ist aktuell.' : failedChecks(d)}\n\n`
    : looked ? `Display-Hub: ${d.why || WORD[d.state]} Bitte das Protokoll speichern und weitergeben.\n\n`
    : 'Der Display-Hub war nicht dabei. Die Suche über I2C kann es versuchen, wenn ein Monitor am Dock ein Bild zeigt. Fragt Android nach „Display spiegeln“, stimme zu.\n\n';
  const extra = [...write, ...add, hub, ...(looked ? [LOG] : [])];
  if (!plan.length) {
    const open = PARTS.filter((id) => ['error', 'unknown', 'later'].includes(r[id]?.state));
    if (open.length) show('Nicht alles ließ sich prüfen', open.map((id) => `${NAME[id]}: ${r[id].why || WORD[r[id].state]}`).join('\n'), [[...back, true], ...extra, ['Noch einmal prüfen', check]]);
    else show(r.dphub?.now ? 'Display-Hub gefunden' : 'Alles aktuell', hubText + 'Das Dock steckt noch im Wartungsmodus und muss einmal vom Strom.', [[...back, true], ...extra]);
    return;
  }
  const picked = new Set(plan.filter((p) => !p.untested).map((p) => p.id));
  show(plan.length === 1 ? 'Ein Chip ist veraltet' : plan.length + ' Chips sind veraltet', (looked ? hubText : '') + (failed.length ? 'Nicht geprüft: ' + failed.map((id) => NAME[id]).join(', ') : ''));
  const go = document.createElement('button'); go.className = 'main'; go.textContent = 'Ausgewählte aktualisieren'; go.disabled = !picked.size;
  go.onclick = () => guarded(async () => { await flow.update([...picked]); summary(); });
  const normal = document.createElement('button'); normal.textContent = 'Nichts ändern'; normal.onclick = back[1];
  $('choice').replaceChildren(...plan.map((p) => {
    const l = document.createElement('label'), i = document.createElement('input'), s = document.createElement('span');
    i.type = 'checkbox'; i.checked = !p.untested;
    i.onchange = () => { i.checked ? picked.add(p.id) : picked.delete(p.id); go.disabled = !picked.size; };
    s.textContent = `${NAME[p.id]} (${r[p.id].version})`;
    if (p.untested) { const w = document.createElement('small'); w.textContent = 'Dieses Schreiben lief bisher nur gegen ein simuliertes Dock. Es kann das Dock unbrauchbar machen.'; s.append(w); }
    l.append(i, s); return l;
  }));
  $('actions').replaceChildren(go, ...extra.map(([label, fn]) => { const b = document.createElement('button'); b.textContent = label; b.onclick = fn; return b; }), normal);
}
const failedChecks = (d) => d.checks ? 'Nicht freigegeben. ' + (d.checks.filter((c) => !c.ok).map((c) => `${c.name}: ${c.detail || 'nicht bestanden'}.`).join(' ') || d.why || `Das ist ${WORD[d.state]}.`) + ' Bitte das Protokoll speichern und weitergeben.' : '';
function confirmHub() {
  const d = flow.results.dphub, repair = d.unlock === 'repair';
  show(repair ? 'Update fortsetzen?' : 'Display-Firmware schreiben?', [
    repair ? 'Der Chip hat gerade keine vollständige Firmware. Docktor schreibt 3.13.005, und wenn das nicht klappt, deine Sicherung.'
      : `Von ${d.version} auf 3.13.005. Docktor macht erst einen Schreibtest. Besteht er, löscht es den Chip, schreibt neu und liest alles zurück. Geht das schief, kommt deine Sicherung zurück.`,
    'Dieses Schreiben lief noch nie an einem echten Dock. Der Chip hat nur einen Firmwareplatz: Fällt währenddessen der Strom aus oder startet die neue Firmware nicht, kann das Dock dauerhaft ohne Bild bleiben.',
    'Netzteil und Kabel bis zum Ende stecken lassen und die App offen halten.'].join('\n\n'),
  [['Jetzt schreiben', () => guarded(async () => {
    log('Schreiben der Display-Firmware per Knopfdruck bestätigt');
    try { const end = await flow.writeDisplayHub(); summary(); if (end.state === 'ok') $('title').textContent = 'Display-Hub ist aktualisiert'; } finally { flow.stuck = !!(await ui.journal.load())?.open; }
  }), true], ['Zurück', summary]]);
}

const pick = () => $('pick').click();
$('pick').onchange = async (e) => {
  const list = [...e.target.files]; e.target.value = '';
  if (!list.length) return;
  try {
    const { found, rejected } = await identify(await Promise.all(list.map(async (f) => ({ name: f.name, data: new Uint8Array(await f.arrayBuffer()) }))));
    files = { ...files, ...found }; await store.save(files);
    // Added after the search: the hub stays as it was read, only the decision is made again.
    if (found.dphub && flow?.hub && !busy) { flow.fw.dphub = files.dphub; return guarded(async () => { await flow.judgeDisplayHub(); summary(); }); }
    home(rejected.length ? 'Nicht übernommen, weil der Inhalt vom Lenovo-Paket 3.7.04 abweicht: ' + rejected.join(', ') : Object.keys(found).length ? '' : 'In der Auswahl war keine passende Firmwaredatei.');
  } catch (err) { home(err.message); }
};

function home(note = '') {
  const missing = Object.keys(MANIFEST).filter((id) => !files[id] && !MANIFEST[id].optional);
  if (missing.length && !demo) {
    show('Firmware auswählen', [note, 'Wähle die Dateien aus dem entpackten Lenovo-Paket 3.7.04, einzeln oder als ZIP. Sie bleiben auf diesem Gerät.'].filter(Boolean).join('\n\n'), [['Dateien auswählen', pick, true]]);
    $('files').hidden = false;
    $('files').replaceChildren(...Object.entries(MANIFEST).map(([id, m]) => { const li = document.createElement('li'); li.className = files[id] ? '' : 'missing'; li.textContent = (files[id] ? 'Vorhanden: ' : m.optional ? 'Nur für den Display-Hub: ' : 'Fehlt: ') + (m.source || m.name); return li; }));
    return;
  }
  const fw = demo ? demoFirmware() : prepare(files);
  let t;
  if (demo) t = new SimTransport(fw, { audio: 'old', hx3: 'old', delay: 1 });
  else if (native) t = new AndroidTransport(native);
  else if (WebTransport.available()) t = new WebTransport(ask);
  else return show('Dieser Browser erreicht kein USB', 'Nimm die Android-App oder öffne die Seite in Chrome.');
  flow = new Flow(t, fw, ui);
  show(demo ? 'Simuliertes Dock' : 'Dock anschließen', [note, demo ? 'Hier wird nichts angeschlossen und nichts geschrieben.' : 'Erst das Netzteil ans Dock, dann das USB-C-Kabel ans Handy. Die Prüfung schreibt nichts, schaltet das Dock aber kurz in den Wartungsmodus.'].filter(Boolean).join('\n\n'), [['Dock prüfen', check, true], ...(demo || files.dphub ? [] : [['Display-Firmware auswählen', pick]])]);
}
$('demo').onclick = () => { if (busy) return; demo = !demo; $('demo').textContent = demo ? 'Demo beenden' : 'Ohne Dock ausprobieren'; blank(); home(); };

const before = await store.get('log').catch(() => null);
if (before?.length) lines = [...before, ''];
log('Docktor 0.3.3, ' + new Date().toISOString().slice(0, 10) + ', ' + (native ? 'Android-App' : 'Browser') + ', ' + navigator.userAgent);
files = await store.load().catch(() => ({}));
home((await store.get('hub').catch(() => null))?.open ? 'Ein Display-Update wurde nicht fertig. Das Dock am Netzteil lassen, prüfen und dann den Display-Hub suchen.' : '');
