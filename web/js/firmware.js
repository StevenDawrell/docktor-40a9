// Firmware files: recognise, verify, unpack. Nothing here talks to hardware.
export const hex = (u8) => Array.from(u8, (b) => b.toString(16).padStart(2, '0')).join('');
export const unhex = (s) => Uint8Array.from(s.match(/../g) || [], (h) => parseInt(h, 16));
export const same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
const view = (u8) => new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
const text = (u8) => new TextDecoder('latin1').decode(u8);

export async function sha256(u8) {
  return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', u8)));
}

// Lenovo package 3.7.04. Only these exact files are ever written to a dock.
export const MANIFEST = {
  ptc: { name: 'LENOVO_DUCE_B0_PATCH_04-0E-99.PTC', source: 'FWUpdate0099.exe', sha: '0c44be2907dba47289dfa9452590d00f235b5d0d99e9c48f665a855ee20d8ef1' },
  hx3t1: { name: 'lenovoduceu1u2modL1_with_settings.bin', sha: '94d1344935a39a34d0eae0c1e311abd2147fcef476fab62e92d78bdefe993b25' },
  hx3t2: { name: 'hx3_tier2_hx3cdvk_disu1u2_20161108.bin', sha: 'ca32bddcd7fc1ec8be724dbfb179d8a662cefeb0b584e8ef079ae327146e8737' },
  ccg1: { name: 'CCG4_FW1.cyacd', sha: '9c6601f3bf0c81f75366aa2c95061a00e4ac79647b7660c3d14b1a7af25b997f' },
  ccg2: { name: 'CCG4_FW2.cyacd', sha: '74f6e92ff03c1c8476743770a476b60b49e55d6d78df56d2e3189ccf1b830dac' },
  bbfw: { name: 'cyusfw_210_R23.img', sha: 'aeac8b52838312b5abdb74b2cc6b4edb4d374adc28bc5a66ed6f06102d7ab1d6' },
  bbcfg: { name: 'cyus_bbcfg_210_R23.cyacd', sha: '44edbbfc406a3f02adbf9ab3864eb372351c40b864dbb7116d02d0cad0ca3f4e' },
  // optional: everything else works without it
  dphub: { name: 'leaf_firmware_duce_Ver3_13_005.eeprom', optional: true, sha: '6fc9827416aba7d03bd9be38aca76be4feb99a8a6af99dbab7cf77fc002a7913' },
};

async function inflate(u8, format) {
  const s = new Blob([u8]).stream().pipeThrough(new DecompressionStream(format));
  return new Uint8Array(await new Response(s).arrayBuffer());
}

// FWUpdate0099.exe is only read as data. Its table entries are
// [offset u32][size u32][packed u32][name], the payloads are zlib streams.
export async function extractPtc(exe) {
  const at = text(exe).lastIndexOf('LENOVO_DUCE_B0_PATCH_04-0E-99');
  if (at < 12) throw new Error('In dieser FWUpdate-Datei steckt kein Audio-Patch 04-0E-99.');
  const v = view(exe);
  const off = v.getUint32(at - 12, true), size = v.getUint32(at - 8, true), packed = v.getUint32(at - 4, true);
  if (off + packed > exe.length) throw new Error('Die FWUpdate-Datei ist unvollständig.');
  const out = await inflate(exe.slice(off, off + packed), 'deflate');
  if (out.length !== size) throw new Error('Der Audio-Patch ließ sich nicht vollständig entpacken.');
  return out;
}

export async function unzip(u8) {
  const v = view(u8);
  let e = u8.length - 22;
  while (e >= 0 && v.getUint32(e, true) !== 0x06054b50) e--;
  if (e < 0) throw new Error('Das ZIP ist beschädigt.');
  const out = [];
  let p = v.getUint32(e + 16, true);
  for (let n = v.getUint16(e + 10, true); n > 0; n--) {
    const method = v.getUint16(p + 10, true), packed = v.getUint32(p + 20, true);
    const nl = v.getUint16(p + 28, true), xl = v.getUint16(p + 30, true), cl = v.getUint16(p + 32, true);
    const lo = v.getUint32(p + 42, true), name = text(u8.subarray(p + 46, p + 46 + nl));
    const start = lo + 30 + v.getUint16(lo + 26, true) + v.getUint16(lo + 28, true);
    if (!name.endsWith('/')) {
      const raw = u8.slice(start, start + packed);
      if (method !== 0 && method !== 8) throw new Error('Unbekannte ZIP-Kompression bei ' + name);
      out.push({ name, data: method ? await inflate(raw, 'deflate-raw') : raw });
    }
    p += 46 + nl + xl + cl;
  }
  return out;
}

// Takes [{name, data}], returns {found: {id: Uint8Array}, rejected: [name]}.
export async function identify(files) {
  const found = {}, rejected = [];
  const byHash = Object.fromEntries(Object.entries(MANIFEST).map(([id, m]) => [m.sha, id]));
  for (const f of files) {
    const base = f.name.split(/[\\/]/).pop();
    if (/\.zip$/i.test(base)) {
      const r = await identify(await unzip(f.data));
      Object.assign(found, r.found); rejected.push(...r.rejected);
      continue;
    }
    let data = f.data;
    if (/^fwupdate.*\.exe$/i.test(base)) try { data = await extractPtc(data); } catch { /* rejected below, the other files still count */ }
    const id = byHash[await sha256(data)];
    if (id) found[id] = data;
    else if (Object.values(MANIFEST).some((m) => m.name.toLowerCase() === base.toLowerCase()) || /^fwupdate/i.test(base)) rejected.push(base);
  }
  return { found, rejected };
}

export function parseSrec(u8) {
  const out = [];
  for (const raw of text(u8).split(/\r?\n/)) {
    const ln = raw.trim();
    if (!ln.startsWith('S3')) continue;
    const b = unhex(ln.slice(2));
    if (b.length !== b[0] + 1) throw new Error('Audio-Patch: Zeile mit falscher Länge.');
    if ((b.reduce((a, c) => a + c, 0) & 255) !== 255) throw new Error('Audio-Patch: Prüfsumme falsch.');
    out.push({ addr: view(b).getUint32(1), data: b.slice(5, -1) });
  }
  if (!out.length) throw new Error('Audio-Patch: keine Daten.');
  return out;
}

export function parseCyacd(u8) {
  const rows = [];
  for (const raw of text(u8).split(/\r?\n/)) {
    const ln = raw.trim();
    if (!ln.startsWith(':')) continue;
    const b = unhex(ln.slice(1)), len = (b[3] << 8) | b[4];
    if (b.length !== len + 6) throw new Error('CYACD: Zeile mit falscher Länge.');
    if (b.reduce((a, c) => a + c, 0) & 255) throw new Error('CYACD: Prüfsumme falsch.');
    rows.push({ row: (b[1] << 8) | b[2], data: b.slice(5, -1) });
  }
  if (!rows.length) throw new Error('CYACD: keine Daten.');
  return rows;
}

const sum32 = (u8) => {
  const v = view(u8); let s = 0;
  for (let i = 0; i + 4 <= u8.length; i += 4) s = (s + v.getUint32(i, true)) >>> 0;
  return s;
};

export function cyusConfigOk(block) { // first 512 bytes of the bridge config
  return text(block.subarray(0, 4)) === 'CYUS' && view(block).getUint32(8, true) === sum32(block.subarray(12, 512));
}

export function parseBridge(img, cfgFile) {
  const v = view(img), words = v.getUint32(8, true), load = v.getUint32(12, true);
  const payload = img.slice(16, 16 + 4 * words), check = v.getUint32(img.length - 4, true);
  if (load !== 0x2200 || payload.length !== 4 * words || check !== sum32(payload)) throw new Error('Bridge-Firmware ist ungültig.');
  const config = new Uint8Array(0xa00);
  for (const r of parseCyacd(cfgFile)) {
    const a = r.row * 128;
    if (a < 0x1800 || a + r.data.length > 0x2200) throw new Error('Bridge-Konfiguration liegt außerhalb des erlaubten Bereichs.');
    config.set(r.data, a - 0x1800);
  }
  if (!cyusConfigOk(config)) throw new Error('Bridge-Konfiguration: Prüfsumme falsch.');
  const sig = new Uint8Array(4); view(sig).setUint32(0, check, true);
  return { payload, config, sig };
}

// CCG version block: 8 bytes, last two hold patch, major/minor.
export const ccgVersion = (b) => [b[7] >> 4, b[7] & 15, b[6]];
// HX3 EEPROM image: version as u32 little endian at 0x2c.
export const hx3Version = (d) => [d[0x2f], d[0x2e], d[0x2d], d[0x2c]];
export const compare = (a, b) => { for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return Math.sign(a[i] - b[i]); return 0; };

export function prepare(files) {
  for (const id of Object.keys(MANIFEST)) if (!files[id] && !MANIFEST[id].optional) throw new Error('Es fehlt: ' + (MANIFEST[id].source || MANIFEST[id].name));
  const ccg = [parseCyacd(files.ccg1), parseCyacd(files.ccg2)];
  for (const rows of ccg) if (rows.some((r) => r.data.length !== 256)) throw new Error('CCG4: Zeilenlänge falsch.');
  const ccgId = ccg[0][0].data.slice(224, 232);
  return { audio: parseSrec(files.ptc), hx3: [files.hx3t1, files.hx3t2], ccg, ccgId, bridge: parseBridge(files.bbfw, files.bbcfg), dphub: files.dphub };
}
