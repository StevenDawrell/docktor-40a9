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
  dphub: 'Verteilt das Bild auf die Monitore (Synaptics VMM2322). Lenovo aktualisiert ihn über den DisplayPort-Hilfskanal. Diese App probiert einen zweiten Weg über I2C, der am 40A9 noch nicht bestätigt ist: sie sucht, liest und sichert nur, sie schreibt nichts. Ein Monitor sollte angeschlossen und an sein.',
};
const WORD = { ok: 'aktuell', old: 'veraltet', newer: 'neuer als das Paket', unknown: 'nicht bewertet', error: 'Fehler', busy: 'wird geprüft', written: 'Neustart nötig', offsite: 'keine Antwort', later: 'wird später geprüft', idle: 'offen' };
let files = {}, flow, demo = false, lines = [], busy = false;

function log(s) { lines.push(new Date().toTimeString().slice(0, 8) + ' ' + s); $('log').textContent = lines.join('\n'); }
function show(title, text = '', actions = []) {
  $('title').textContent = title; $('text').textContent = text; $('files').hidden = true; $('bar').hidden = true; $('choice').replaceChildren();
  $('actions').replaceChildren(...actions.map(([label, fn, main]) => { const b = document.createElement('button'); b.textContent = label; if (main) b.className = 'main'; b.onclick = fn; return b; }));
}
const chip = (id) => document.querySelector(`[data-id=${id}]`);
function paint(id, r) { const c = chip(id); c.dataset.state = r.state; c.querySelector('i').textContent = WORD[r.state]; c.why = [r.version && `Im Dock: ${r.version}.`, r.why].filter(Boolean).join(' '); stage?.setState(id, r.state); }
function blank() { for (const id of PARTS) { const c = chip(id); delete c.dataset.state; c.querySelector('i').textContent = ''; c.why = ''; stage?.setState(id, 'idle'); } current = null; for (const id of PARTS) chip(id).removeAttribute('aria-current'); $('detail').textContent = 'Tippe auf einen Chip im Dock, um mehr zu erfahren.'; }
let current = null;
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
$('savelog').onclick = () => saveFile('docktor-protokoll.txt', new TextEncoder().encode(lines.join('\n') + '\n'));

const ui = {
  log, status: paint,
  step: (t) => { show(t, 'Kabel und Netzteil nicht anfassen.'); log(t); },
  progress: (id, f) => { $('bar').hidden = false; $('bar').value = Math.min(1, f); },
  writing: (on) => { native?.writing(on); window.onbeforeunload = on ? (e) => e.preventDefault() : null; },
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
    show('Hier ging es nicht weiter', e.message, [['Noch einmal prüfen', check, true]]);
  } finally { busy = false; }
}
const check = () => guarded(async () => { blank(); await flow.check(); summary(); });

function summary() {
  const plan = flow.plan(), r = flow.results, failed = PARTS.filter((id) => r[id]?.state === 'error');
  const back = ['Dock in den Normalbetrieb bringen', () => guarded(async () => { await flow.finish(); home('Fertig. Das Dock arbeitet wieder normal.'); })];
  const hub = ['Display-Hub suchen', () => guarded(async () => { await flow.searchDisplayHub(); summary(); })];
  const hubText = r.dphub?.now ? `Display-Hub: Version ${r.dphub.version || 'unbekannt'}. ${r.dphub.state === 'old' ? 'Er ist veraltet, das Update ist aber noch gesperrt. ' : ''}Bitte das Protokoll speichern und weitergeben.\n\n`
    : r.dphub?.state !== 'idle' ? `Display-Hub: ${r.dphub?.why || WORD[r.dphub?.state]} Bitte das Protokoll speichern und weitergeben.\n\n`
    : 'Der Display-Hub war nicht dabei. Die Suche über I2C kann es versuchen, wenn ein Monitor angeschlossen und an ist.\n\n';
  if (!plan.length) {
    const open = PARTS.filter((id) => ['error', 'unknown', 'later'].includes(r[id]?.state));
    if (open.length) show('Nicht alles ließ sich prüfen', open.map((id) => `${NAME[id]}: ${r[id].why || WORD[r[id].state]}`).join('\n'), [[...back, true], hub, ['Noch einmal prüfen', check]]);
    else show(r.dphub?.now ? 'Display-Hub gefunden' : 'Alles aktuell', hubText + 'Das Dock steckt noch im Wartungsmodus und muss einmal vom Strom.', [[...back, true], hub]);
    return;
  }
  const picked = new Set(plan.filter((p) => !p.untested).map((p) => p.id));
  show(plan.length === 1 ? 'Ein Chip ist veraltet' : plan.length + ' Chips sind veraltet', (r.dphub?.state !== 'idle' ? hubText : '') + (failed.length ? 'Nicht geprüft: ' + failed.map((id) => NAME[id]).join(', ') : ''));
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
  const seek = document.createElement('button'); seek.textContent = hub[0]; seek.onclick = hub[1];
  $('actions').replaceChildren(go, seek, normal);
}

const pick = () => $('pick').click();
$('pick').onchange = async (e) => {
  const list = [...e.target.files]; e.target.value = '';
  if (!list.length) return;
  try {
    const { found, rejected } = await identify(await Promise.all(list.map(async (f) => ({ name: f.name, data: new Uint8Array(await f.arrayBuffer()) }))));
    files = { ...files, ...found }; await store.save(files);
    home(rejected.length ? 'Nicht übernommen, weil der Inhalt vom Lenovo-Paket 3.7.04 abweicht: ' + rejected.join(', ') : Object.keys(found).length ? '' : 'In der Auswahl war keine passende Firmwaredatei.');
  } catch (err) { home(err.message); }
};

function home(note = '') {
  const missing = Object.keys(MANIFEST).filter((id) => !files[id]);
  if (missing.length && !demo) {
    show('Firmware auswählen', [note, 'Wähle die Dateien aus dem entpackten Lenovo-Paket 3.7.04, einzeln oder als ZIP. Sie bleiben auf diesem Gerät.'].filter(Boolean).join('\n\n'), [['Dateien auswählen', pick, true]]);
    $('files').hidden = false;
    $('files').replaceChildren(...Object.entries(MANIFEST).map(([id, m]) => { const li = document.createElement('li'); li.className = files[id] ? '' : 'missing'; li.textContent = (files[id] ? 'Vorhanden: ' : 'Fehlt: ') + (m.source || m.name); return li; }));
    return;
  }
  const fw = demo ? demoFirmware() : prepare(files);
  let t;
  if (demo) t = new SimTransport(fw, { audio: 'old', hx3: 'old', delay: 1 });
  else if (native) t = new AndroidTransport(native);
  else if (WebTransport.available()) t = new WebTransport(ask);
  else return show('Dieser Browser erreicht kein USB', 'Nimm die Android-App oder öffne die Seite in Chrome.');
  flow = new Flow(t, fw, ui);
  show(demo ? 'Simuliertes Dock' : 'Dock anschließen', [note, demo ? 'Hier wird nichts angeschlossen und nichts geschrieben.' : 'Erst das Netzteil ans Dock, dann das USB-C-Kabel ans Handy. Die Prüfung schreibt nichts, schaltet das Dock aber kurz in den Wartungsmodus.'].filter(Boolean).join('\n\n'), [['Dock prüfen', check, true]]);
}
$('demo').onclick = () => { if (busy) return; demo = !demo; $('demo').textContent = demo ? 'Demo beenden' : 'Ohne Dock ausprobieren'; blank(); home(); };

log('Docktor 0.2.0, ' + (native ? 'Android-App' : 'Browser') + ', ' + navigator.userAgent);
files = await store.load().catch(() => ({}));
home();
